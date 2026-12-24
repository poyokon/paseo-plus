import { useState } from "react";
import { UnreadAgentRow } from "../unread-agent-row";
import type { AgentRef, PluginSidebarViewProps, ProjectRef, WorkspaceRef } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { SidebarDecision, SidebarPendingSignal } from "../../shared/sidebar-pending";
import type { SidebarGroupingMode } from "../../shared/sidebar-view";
import { SectionErrorBoundary } from "./error-boundary";
import type { SidebarEmptyStateKind, SidebarGroupEntry } from "./model";
import {
  GroupHeaderRow,
  ProjectHeaderRow,
  WorkspaceItemRow,
  getProjectWorkspaceRailLeft,
  indicatorColor,
  type WorkspaceRowBotContext,
} from "./rows";
import { sidebarStyles } from "./styles";
import type { SidebarSectionDividers } from "./use-sidebar-data";

export interface SidebarRowSharedProps {
  readonly activeWorkspaceKey: string | null;
  readonly effectivePinnedKeys: ReadonlySet<string>;
  readonly runningAgentWorkspaceKeys: ReadonlySet<string>;
  readonly hitstopKeys: ReadonlySet<string>;
  readonly showDiffStat: boolean;
  readonly showHostBadges: boolean;
  readonly hostLabelsById: ReadonlyMap<string, string>;
  readonly botRowContext: WorkspaceRowBotContext;
  readonly pendingSignals: ReadonlyMap<string, SidebarPendingSignal>;
  readonly onIgnorePendingDecision: (decision: SidebarDecision) => void;
  readonly onTogglePin: (ref: WorkspaceRef, currentPinned: boolean) => void;
  readonly onRequestArchive: (ref: WorkspaceRef, title: string) => void;
  readonly onCapture: (ref: WorkspaceRef, title: string) => void;
  readonly navigation: PluginSidebarViewProps["navigation"];
  readonly theme: PluginSidebarViewProps["theme"];
  readonly compact: boolean;
}

export interface CollapsibleWorkspaceSectionProps {
  readonly keyPrefix: string;
  readonly boundaryLabel: string;
  readonly title: string;
  readonly iconName: "BellDot" | "Activity" | "Factory" | "Clock";
  readonly iconColor: string;
  readonly badgeBg: string;
  readonly badgeColor: string;
  readonly badgeWeight: "600" | "700";
  readonly collapsed: boolean;
  readonly isSearching: boolean;
  readonly onToggle: () => void;
  readonly workspaces: readonly WorkspaceRef[];
  readonly showDivider: boolean;
  readonly showPendingStatus?: boolean;
  readonly shared: SidebarRowSharedProps;
}

export function CollapsibleWorkspaceSection({
  keyPrefix,
  boundaryLabel,
  title,
  iconName,
  iconColor,
  badgeBg,
  badgeColor,
  badgeWeight,
  collapsed,
  isSearching,
  onToggle,
  workspaces,
  showDivider,
  showPendingStatus,
  shared,
}: CollapsibleWorkspaceSectionProps) {
  if (workspaces.length === 0) {
    return null;
  }
  const { theme, compact } = shared;
  const { colors } = theme;
  const isCollapsed = collapsed && !isSearching;

  return (
    <SectionErrorBoundary label={boundaryLabel} theme={theme}>
      <View style={sidebarStyles.collapsibleSectionWrap}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${isCollapsed ? "展开" : "折叠"}${title}工作区，共 ${workspaces.length} 个`}
          onPress={onToggle}
          style={({ pressed }) => [
            sidebarStyles.collapsibleSectionHeader,
            compact ? sidebarStyles.collapsibleSectionHeaderCompact : null,
            { backgroundColor: pressed ? colors.surface2 : "transparent" },
          ]}
        >
          <Icon
            name={isCollapsed ? "ChevronRight" : "ChevronDown"}
            size={13}
            color={colors.foregroundMuted}
          />
          <Icon name={iconName} size={13} color={iconColor} />
          <Text
            accessibilityRole="header"
            style={[sidebarStyles.sectionTitle, { color: colors.foreground }]}
          >
            {title}
          </Text>
          <View style={[sidebarStyles.countBadge, { backgroundColor: badgeBg }]}>
            <Text
              style={[
                sidebarStyles.countBadgeText,
                { color: badgeColor, fontWeight: badgeWeight },
              ]}
            >
              {workspaces.length}
            </Text>
          </View>
        </Pressable>

        {!isCollapsed
          ? workspaces.map((workspaceRef) => {
              const signal = showPendingStatus
                ? shared.pendingSignals.get(workspaceRef.key)
                : undefined;
              return (
                <WorkspaceItemRow
                  key={`${keyPrefix}:${workspaceRef.key}`}
                  reference={workspaceRef}
                  active={shared.activeWorkspaceKey === workspaceRef.key}
                  effectivePinned={shared.effectivePinnedKeys.has(workspaceRef.key)}
                  hasRunningAgent={shared.runningAgentWorkspaceKeys.has(workspaceRef.key)}
                  hitstopActive={shared.hitstopKeys.has(workspaceRef.key)}
                  showProjectName
                  showDiffStat={shared.showDiffStat}
                  hostLabel={
                    shared.showHostBadges
                      ? (shared.hostLabelsById.get(workspaceRef.hostId) ?? null)
                      : null
                  }
                  botContext={shared.botRowContext}
                  navigation={shared.navigation}
                  theme={theme}
                  compact={compact}
                  pendingStatus={signal}
                  onIgnorePending={
                    signal?.kind === "decision"
                      ? () => shared.onIgnorePendingDecision(signal)
                      : undefined
                  }
                  onTogglePin={shared.onTogglePin}
                  onRequestArchive={shared.onRequestArchive}
                  onCapture={shared.onCapture}
                />
              );
            })
          : null}

        {showDivider ? (
          <View style={[sidebarStyles.sectionDivider, { backgroundColor: colors.border }]} />
        ) : null}
      </View>
    </SectionErrorBoundary>
  );
}

export interface SidebarWorkspaceSectionsProps {
  readonly isSearching: boolean;
  readonly hiddenUnread: readonly AgentRef[];
  readonly unreadWorkspaces: readonly WorkspaceRef[];
  readonly pendingWorkspaces: readonly WorkspaceRef[];
  readonly standardRunningWorkspaces: readonly WorkspaceRef[];
  readonly factoryTaskWorkspaces: readonly WorkspaceRef[];
  readonly factoryRunningWorkspaces: readonly WorkspaceRef[];
  readonly recentWorkspaces: readonly WorkspaceRef[];
  readonly unreadSectionCollapsed: boolean;
  readonly pendingSectionCollapsed: boolean;
  readonly runningSectionCollapsed: boolean;
  readonly factoryTaskSectionCollapsed: boolean;
  readonly factoryRunningSectionCollapsed: boolean;
  readonly recentSectionCollapsed: boolean;
  readonly onToggleUnread: () => void;
  readonly onTogglePending: () => void;
  readonly onToggleRunning: () => void;
  readonly onToggleFactoryTask: () => void;
  readonly onToggleFactoryRunning: () => void;
  readonly onToggleRecent: () => void;
  readonly dividers: SidebarSectionDividers;
  readonly shared: SidebarRowSharedProps;
}

export function SidebarWorkspaceSections({
  isSearching,
  hiddenUnread,
  unreadWorkspaces,
  pendingWorkspaces,
  standardRunningWorkspaces,
  factoryTaskWorkspaces,
  factoryRunningWorkspaces,
  recentWorkspaces,
  unreadSectionCollapsed,
  pendingSectionCollapsed,
  runningSectionCollapsed,
  factoryTaskSectionCollapsed,
  factoryRunningSectionCollapsed,
  recentSectionCollapsed,
  onToggleUnread,
  onTogglePending,
  onToggleRunning,
  onToggleFactoryTask,
  onToggleFactoryRunning,
  onToggleRecent,
  dividers,
  shared,
}: SidebarWorkspaceSectionsProps) {
  const { colors } = shared.theme;
  const [expanded, setExpanded] = useState(false);
  const runningColor = indicatorColor("running", colors);

  return (
    <>
      {hiddenUnread.length > 0 && <SectionErrorBoundary label="隐藏子会话未读" theme={shared.theme}>
        <Pressable accessibilityRole="button" accessibilityState={{ expanded }}
          style={sidebarStyles.collapsibleSectionHeader} onPress={() => setExpanded(!expanded)}>
          <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={13} color={colors.foregroundMuted} />
          <Text style={{ color: colors.statusWarning, fontSize: 13 }}>隐藏子会话未读 · {hiddenUnread.length}</Text>
        </Pressable>
        {expanded && hiddenUnread.map(ref => <UnreadAgentRow key={ref.key} reference={ref} theme={shared.theme}
          openAgent={() => shared.navigation.openAgent(ref)} />)}
      </SectionErrorBoundary>}
      <CollapsibleWorkspaceSection
        keyPrefix="unread"
        boundaryLabel="未读区"
        title="未读"
        iconName="BellDot"
        iconColor={colors.statusWarning}
        badgeBg={colors.surface2}
        badgeColor={colors.statusWarning}
        badgeWeight="700"
        collapsed={unreadSectionCollapsed}
        isSearching={isSearching}
        onToggle={onToggleUnread}
        workspaces={unreadWorkspaces}
        showDivider={dividers.belowUnread}
        shared={shared}
      />
      <CollapsibleWorkspaceSection
        keyPrefix="pending"
        boundaryLabel="待处理区"
        title="待处理"
        iconName="Clock"
        iconColor={colors.statusWarning}
        badgeBg={colors.surface2}
        badgeColor={colors.statusWarning}
        badgeWeight="700"
        collapsed={pendingSectionCollapsed}
        isSearching={isSearching}
        onToggle={onTogglePending}
        workspaces={pendingWorkspaces}
        showDivider={dividers.belowPending}
        showPendingStatus
        shared={shared}
      />
      <CollapsibleWorkspaceSection
        keyPrefix="running"
        boundaryLabel="运行中区"
        title="运行中"
        iconName="Activity"
        iconColor={runningColor}
        badgeBg={colors.surface2}
        badgeColor={runningColor}
        badgeWeight="700"
        collapsed={runningSectionCollapsed}
        isSearching={isSearching}
        onToggle={onToggleRunning}
        workspaces={standardRunningWorkspaces}
        showDivider={dividers.belowRunning}
        shared={shared}
      />
      <CollapsibleWorkspaceSection
        keyPrefix="factory-task"
        boundaryLabel="工厂任务区"
        title="工厂任务"
        iconName="Factory"
        iconColor={colors.foregroundMuted}
        badgeBg={colors.surface1}
        badgeColor={colors.foregroundMuted}
        badgeWeight="600"
        collapsed={factoryTaskSectionCollapsed}
        isSearching={isSearching}
        onToggle={onToggleFactoryTask}
        workspaces={factoryTaskWorkspaces}
        showDivider={dividers.belowFactoryTask}
        shared={shared}
      />
      <CollapsibleWorkspaceSection
        keyPrefix="factory-running"
        boundaryLabel="工厂执行中区"
        title="工厂执行中"
        iconName="Factory"
        iconColor={runningColor}
        badgeBg={colors.surface2}
        badgeColor={runningColor}
        badgeWeight="700"
        collapsed={factoryRunningSectionCollapsed}
        isSearching={isSearching}
        onToggle={onToggleFactoryRunning}
        workspaces={factoryRunningWorkspaces}
        showDivider={dividers.belowFactoryRunning}
        shared={shared}
      />
      <CollapsibleWorkspaceSection
        keyPrefix="recent"
        boundaryLabel="最近区"
        title="最近"
        iconName="Clock"
        iconColor={colors.foregroundMuted}
        badgeBg={colors.surface1}
        badgeColor={colors.foregroundMuted}
        badgeWeight="600"
        collapsed={recentSectionCollapsed}
        isSearching={isSearching}
        onToggle={onToggleRecent}
        workspaces={recentWorkspaces}
        showDivider={dividers.belowRecent}
        shared={shared}
      />
    </>
  );
}

export interface PinnedWorkspacesSectionProps {
  readonly workspaces: readonly WorkspaceRef[];
  readonly showDivider: boolean;
  readonly shared: SidebarRowSharedProps;
}

export function PinnedWorkspacesSection({
  workspaces,
  showDivider,
  shared,
}: PinnedWorkspacesSectionProps) {
  if (workspaces.length === 0) {
    return null;
  }
  const { theme, compact } = shared;
  const { colors } = theme;

  return (
    <SectionErrorBoundary label="置顶区" theme={theme}>
      <View style={sidebarStyles.pinnedSectionWrap}>
        <View style={sidebarStyles.pinnedHeader}>
          <Icon name="Pin" size={13} color={colors.accent} />
          <Text
            accessibilityRole="header"
            style={[sidebarStyles.sectionTitle, { color: colors.foregroundMuted }]}
          >
            置顶
          </Text>
          <Text style={[sidebarStyles.tabularSmallText, { color: colors.foregroundMuted }]}>
            {workspaces.length}
          </Text>
        </View>

        {workspaces.map((workspaceRef) => (
          <WorkspaceItemRow
            key={workspaceRef.key}
            reference={workspaceRef}
            active={shared.activeWorkspaceKey === workspaceRef.key}
            effectivePinned
            hasRunningAgent={shared.runningAgentWorkspaceKeys.has(workspaceRef.key)}
            hitstopActive={shared.hitstopKeys.has(workspaceRef.key)}
            showProjectName
            showDiffStat={shared.showDiffStat}
            hostLabel={
              shared.showHostBadges
                ? (shared.hostLabelsById.get(workspaceRef.hostId) ?? null)
                : null
            }
            botContext={shared.botRowContext}
            navigation={shared.navigation}
            theme={theme}
            compact={compact}
            onTogglePin={shared.onTogglePin}
            onRequestArchive={shared.onRequestArchive}
            onCapture={shared.onCapture}
          />
        ))}

        {showDivider ? (
          <View style={[sidebarStyles.sectionDivider, { backgroundColor: colors.border }]} />
        ) : null}
      </View>
    </SectionErrorBoundary>
  );
}

export interface ProjectTreeContext {
  readonly groupingMode: SidebarGroupingMode;
  readonly isSearching: boolean;
  readonly collapsedGroupSet: ReadonlySet<string>;
  readonly collapsedProjectSet: ReadonlySet<string>;
  readonly projectDisplayNameByKey: ReadonlyMap<string, string>;
  readonly onToggleGroup: (groupKey: string) => void;
  readonly onToggleProject: (projectKey: string) => void;
  readonly shared: SidebarRowSharedProps;
}

export function ProjectFolderNode({
  group,
  emptyMode = false,
  tree,
}: {
  readonly group: SidebarGroupEntry<ProjectRef, WorkspaceRef>;
  readonly emptyMode?: boolean;
  readonly tree: ProjectTreeContext;
}) {
  const { shared } = tree;
  const { theme, compact } = shared;
  const { colors } = theme;
  const collapseKey = emptyMode ? `empty:${group.key}` : group.key;
  const isGroupCollapsed = !tree.isSearching && tree.collapsedGroupSet.has(collapseKey);
  const childDepth = group.depth + 1;

  return (
    <View>
      <GroupHeaderRow
        title={group.title}
        subtitle={group.subtitle}
        depth={group.depth}
        workspaceCount={emptyMode ? 0 : group.workspaceCount}
        projectCount={group.projectCount}
        collapsed={isGroupCollapsed}
        indicator={emptyMode ? null : group.indicator}
        containsActive={emptyMode ? false : group.containsActive}
        groupingMode={tree.groupingMode}
        theme={theme}
        compact={compact}
        onToggle={() => tree.onToggleGroup(collapseKey)}
      />

      {!isGroupCollapsed ? (
        <>
          {group.subfolders.map((sub) => (
            <ProjectFolderNode
              key={emptyMode ? `empty:${sub.key}` : sub.key}
              group={sub}
              emptyMode={emptyMode}
              tree={tree}
            />
          ))}
          {group.projects.map((projectEntry) => {
            const isProjectCollapsed =
              !emptyMode && !tree.isSearching && tree.collapsedProjectSet.has(projectEntry.ref.key);
            const showWorkspaces =
              !emptyMode && !isProjectCollapsed && projectEntry.workspaces.length > 0;
            return (
              <View
                key={projectEntry.ref.key}
                style={[
                  sidebarStyles.projectNodeWrap,
                  showWorkspaces ? sidebarStyles.projectNodeWithWorkspaces : null,
                ]}
              >
                <ProjectHeaderRow
                  reference={projectEntry.ref}
                  displayNameOverride={tree.projectDisplayNameByKey.get(projectEntry.ref.key)}
                  groupingMode={tree.groupingMode}
                  workspaceCount={emptyMode ? 0 : projectEntry.workspaces.length}
                  pinnedCount={projectEntry.pinnedCount}
                  isEmpty={emptyMode ? true : projectEntry.isEmpty}
                  collapsed={isProjectCollapsed}
                  indicator={emptyMode ? null : projectEntry.indicator}
                  containsActive={emptyMode ? false : projectEntry.containsActive}
                  hostLabel={
                    shared.showHostBadges
                      ? (shared.hostLabelsById.get(projectEntry.ref.hostId) ?? null)
                      : null
                  }
                  depth={childDepth}
                  navigation={shared.navigation}
                  theme={theme}
                  compact={compact}
                  onToggle={
                    emptyMode
                      ? () => shared.navigation.openProject(projectEntry.ref)
                      : () => tree.onToggleProject(projectEntry.ref.key)
                  }
                />

                {showWorkspaces ? (
                  <View
                    style={[
                      sidebarStyles.workspaceRail,
                      {
                        marginLeft: getProjectWorkspaceRailLeft(childDepth),
                        borderLeftWidth: projectEntry.containsActive ? 1.5 : 1,
                        borderLeftColor: projectEntry.containsActive
                          ? colors.accent
                          : colors.border,
                      },
                    ]}
                  >
                    {projectEntry.workspaces.map((workspaceRef) => (
                      <WorkspaceItemRow
                        key={workspaceRef.key}
                        reference={workspaceRef}
                        active={shared.activeWorkspaceKey === workspaceRef.key}
                        effectivePinned={false}
                        hasRunningAgent={shared.runningAgentWorkspaceKeys.has(workspaceRef.key)}
                        hitstopActive={shared.hitstopKeys.has(workspaceRef.key)}
                        showProjectName={false}
                        showDiffStat={shared.showDiffStat}
                        nested
                        hostLabel={null}
                        navigation={shared.navigation}
                        theme={theme}
                        compact={compact}
                        onTogglePin={shared.onTogglePin}
                        onRequestArchive={shared.onRequestArchive}
                        onCapture={shared.onCapture}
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
}

export function ProjectGroupsSection({
  groups,
  tree,
}: {
  readonly groups: readonly SidebarGroupEntry<ProjectRef, WorkspaceRef>[];
  readonly tree: ProjectTreeContext;
}) {
  if (groups.length === 0) {
    return null;
  }
  return (
    <SectionErrorBoundary label="项目分组" theme={tree.shared.theme}>
      <View>
        {groups.map((group) => (
          <ProjectFolderNode key={group.key} group={group} tree={tree} />
        ))}
      </View>
    </SectionErrorBoundary>
  );
}

export function EmptyProjectsSection({
  isSearching,
  hideEmptyProjects,
  emptyProjectCount,
  emptySectionExpanded,
  emptyGroups,
  onToggleEmptySection,
  tree,
}: {
  readonly isSearching: boolean;
  readonly hideEmptyProjects: boolean;
  readonly emptyProjectCount: number;
  readonly emptySectionExpanded: boolean;
  readonly emptyGroups: readonly SidebarGroupEntry<ProjectRef, WorkspaceRef>[];
  readonly onToggleEmptySection: () => void;
  readonly tree: ProjectTreeContext;
}) {
  if (isSearching || !hideEmptyProjects || emptyProjectCount === 0) {
    return null;
  }
  const { theme, compact } = tree.shared;
  const { colors } = theme;

  return (
    <SectionErrorBoundary label="空闲项目" theme={theme}>
      <View style={sidebarStyles.emptySectionWrap}>
        <View style={[sidebarStyles.emptySectionDivider, { backgroundColor: colors.border }]} />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${emptySectionExpanded ? "收起" : "展开"} ${emptyProjectCount} 个空闲项目`}
          onPress={onToggleEmptySection}
          style={({ pressed }) => [
            sidebarStyles.emptySectionToggle,
            compact ? sidebarStyles.emptySectionToggleCompact : null,
            { backgroundColor: pressed ? colors.surface2 : "transparent" },
          ]}
        >
          <Icon
            name={emptySectionExpanded ? "ChevronDown" : "ChevronRight"}
            size={14}
            color={colors.foregroundMuted}
          />
          <Icon name="FolderClock" size={13} color={colors.foregroundMuted} />
          <Text style={[sidebarStyles.sectionTitle, { color: colors.foregroundMuted }]}>
            空闲项目
          </Text>
          <View style={[sidebarStyles.countBadge, { backgroundColor: colors.surface1 }]}>
            <Text
              style={[
                sidebarStyles.countBadgeText,
                { color: colors.foregroundMuted, fontWeight: "600" },
              ]}
            >
              {emptyProjectCount}
            </Text>
          </View>
        </Pressable>

        {emptySectionExpanded
          ? emptyGroups.map((group) => (
              <ProjectFolderNode key={`empty:${group.key}`} group={group} emptyMode tree={tree} />
            ))
          : null}
      </View>
    </SectionErrorBoundary>
  );
}

export function SidebarIdleProjectsHint({
  emptyStateKind,
  theme,
}: {
  readonly emptyStateKind: SidebarEmptyStateKind;
  readonly theme: PluginSidebarViewProps["theme"];
}) {
  if (emptyStateKind !== "all-projects-idle") {
    return null;
  }
  return (
    <View style={sidebarStyles.idleProjectsHint}>
      <Text style={[sidebarStyles.idleProjectsHintText, { color: theme.colors.foregroundMuted }]}>
        当前没有活跃工作区，展开下方空闲项目可快速新建。
      </Text>
    </View>
  );
}

export function SidebarEmptyState({
  emptyStateKind,
  query,
  onClearQuery,
  theme,
}: {
  readonly emptyStateKind: SidebarEmptyStateKind;
  readonly query: string;
  readonly onClearQuery: () => void;
  readonly theme: PluginSidebarViewProps["theme"];
}) {
  if (
    emptyStateKind !== "connecting" &&
    emptyStateKind !== "offline" &&
    emptyStateKind !== "no-search-matches" &&
    emptyStateKind !== "no-projects"
  ) {
    return null;
  }
  const { colors } = theme;

  return (
    <View
      style={[
        sidebarStyles.emptyStateWrap,
        emptyStateKind === "connecting" ? sidebarStyles.emptyStateWrapConnecting : null,
      ]}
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
      <Text style={[sidebarStyles.emptyStateMessage, { color: colors.foregroundMuted }]}>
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
          onPress={onClearQuery}
          style={({ pressed }) => [
            sidebarStyles.clearSearchButton,
            {
              borderColor: colors.border,
              backgroundColor: pressed ? colors.surface2 : colors.surface1,
            },
          ]}
        >
          <Text style={[sidebarStyles.clearSearchText, { color: colors.foreground }]}>
            清除搜索
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
