import {
  useHosts, useRpc, useWorkspaceLayout, useWorkspaces,
  type PluginScreenProps, type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  FACTORY_ROLE_LABELS, factoryDeleteRunsRpc, FACTORY_SCREEN_ID,
  type FactoryOverviewSnapshot, type FactoryRun,
} from "../../shared/factory";
import {
  FactoryButton, FactoryCard, FactoryErrorBoundary, FactoryGhostButton, FactoryNotices,
  FactoryProgressBar, factoryReadOnly, factoryStyles, FactoryTag, FactoryText, type FactoryTheme,
} from "./ui";
import {
  formatDetailSubtitle, IMPERIAL_COPY, isRunWorkspaceArchived, needsUserAttention, runProgressFraction, runTitle,
  stageTitle,
} from "./model";
import {
  activeRunningRuns, attentionQueueRuns, DEFAULT_OVERVIEW_FILTER, deletableRunIds,
  filterAndSortOverviewRuns, groupOverviewRuns, hasActiveOverviewFilters,
  summarizeOverviewCounts, toggleSelectedRunId, type OverviewFilterState,
} from "./overview-model";
import { FactoryOverviewSection } from "./overview-row";
import { FactoryOverviewToolbar } from "./overview-toolbar";
import { FactoryRunRecordDetail, FactoryUrgentActions } from "./panel";
import { openFactoryPanel, useFactoryFeed, useFactorySnapshot } from "./store";

type OverviewMode = "desk" | "all";

const INITIAL_GROUP_LIMIT = 10;
const isLiveWorkspace = (item: { readonly archivingAt: string | null }) => !item.archivingAt;

const STATUS_FILTER_LABELS: Record<Exclude<OverviewFilterState["status"], "all">, string> = {
  attention: IMPERIAL_COPY.pending,
  active: IMPERIAL_COPY.running,
  completed: IMPERIAL_COPY.done,
  canceled: "已终止",
};

function formatActiveFilterSummary(filter: OverviewFilterState): string {
  const parts: string[] = [];
  if (filter.status !== "all") parts.push(STATUS_FILTER_LABELS[filter.status]);
  if (filter.workspaceScope === "live") parts.push("活跃工作区");
  else if (filter.workspaceScope === "archived") parts.push("已归档");
  if (filter.project !== null) parts.push(filter.project);
  const query = filter.query.trim();
  if (query) parts.push(`「${query}」`);
  return parts.join(" · ");
}

export function FactorySidebarItem({ theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  const snapshot = useFactorySnapshot();
  const gates = snapshot?.runs.filter(needsUserAttention).length ?? 0;
  return <SidebarRow icon="Factory" label="软件工厂" active={currentScreen?.screenId === FACTORY_SCREEN_ID}
    onPress={() => openScreen({ screenId: FACTORY_SCREEN_ID })}
    trailing={gates > 0 ? <FactoryTag theme={theme} label={String(gates)} icon="ShieldCheck" tone="warning" /> : null} />;
}

function useOpenWorkspaceBoard(run: FactoryRun, serverId: string, navigation: PluginScreenProps["navigation"]) {
  const workspaceLayout = useWorkspaceLayout(run.workspaceId);
  const toast = useToast();
  return () => {
    try {
      openFactoryPanel(workspaceLayout, run.id);
    } catch {
      toast.show("看板暂时不可用，请从工作区重试", { variant: "warning" });
    }
    navigation?.openWorkspace({ workspaceId: run.workspaceId, serverId });
  };
}

function OverviewRunDetail({
  props, run, snapshot, readOnly, workspaceArchived, backLabel, onBack,
}: {
  props: PluginScreenProps;
  run: FactoryRun;
  snapshot: FactoryOverviewSnapshot;
  readOnly: boolean;
  workspaceArchived: boolean;
  backLabel: string;
  onBack(): void;
}) {
  const { theme, host, navigation } = props;
  const openWorkspace = useOpenWorkspaceBoard(run, host.id, navigation);
  return (
    <View style={factoryStyles.stack}>
      <View style={factoryStyles.row}>
        <FactoryButton theme={theme} icon="ArrowLeft" label={backLabel} onPress={onBack} />
        {!workspaceArchived && <FactoryButton theme={theme} icon="FolderOpen" label={IMPERIAL_COPY.openWorkspace} onPress={openWorkspace} />}
      </View>
      <FactoryRunRecordDetail props={props} run={run} snapshot={snapshot} readOnly={readOnly} overview workspaceArchived={workspaceArchived} />
    </View>
  );
}

function StatusCounter({ theme, label, count, warning, active, onPress }: {
  theme: FactoryTheme;
  label: string;
  count: number;
  warning?: boolean;
  active?: boolean;
  onPress(): void;
}) {
  const { colors } = theme;
  const textColor = warning ? colors.statusWarning : active ? colors.foreground : colors.foregroundMuted;
  const fontSize = theme.fontSize?.sm ?? 12;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${label} ${count}`}
      accessibilityState={{ selected: active }}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        minHeight: 30,
        paddingHorizontal: 9,
        paddingVertical: 4,
        borderRadius: 7,
        borderWidth: 1,
        borderColor: active ? colors.accent : warning ? colors.statusWarning : colors.border,
        backgroundColor: active ? colors.surface2 : colors.surface0,
        opacity: pressed ? 0.75 : 1,
      })}
    >
      <Text style={{ color: textColor, fontSize, fontWeight: warning || active ? "600" : "500" }}>{label}</Text>
      <Text style={{
        color: warning ? colors.statusWarning : colors.foreground,
        fontSize,
        fontWeight: "700",
        fontVariant: ["tabular-nums"],
      }}>{count}</Text>
    </Pressable>
  );
}

function ModeSwitch({ theme, mode, onChange }: {
  theme: FactoryTheme;
  mode: OverviewMode;
  onChange(mode: OverviewMode): void;
}) {
  const { colors } = theme;
  const fontSize = theme.fontSize?.sm ?? 12;
  const options: readonly (readonly [OverviewMode, string])[] = [
    ["desk", IMPERIAL_COPY.desk],
    ["all", IMPERIAL_COPY.all],
  ];
  return (
    <View style={{
      flexDirection: "row",
      alignItems: "center",
      padding: 2,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface0,
      gap: 2,
    }}>
      {options.map(([value, label]) => {
        const selected = mode === value;
        return (
          <Pressable
            key={value}
            accessibilityRole="button"
            accessibilityState={{ selected }}
            onPress={() => onChange(value)}
            style={({ pressed }) => ({
              minHeight: 28,
              paddingHorizontal: 10,
              paddingVertical: 4,
              borderRadius: 6,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: selected ? colors.accent : "transparent",
              opacity: pressed ? 0.8 : 1,
            })}
          >
            <Text style={{
              color: selected ? colors.accentForeground : colors.foregroundMuted,
              fontSize,
              fontWeight: selected ? "600" : "500",
            }}>{label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function DeskMemorialView({
  props, run, queue, currentIndex, readOnly, workspaceArchived, runningCount,
  onSelectRun, onPrev, onNext, onInspect, onShowAll,
}: {
  props: PluginScreenProps;
  run: FactoryRun;
  queue: readonly FactoryRun[];
  currentIndex: number;
  readOnly: boolean;
  workspaceArchived: boolean;
  runningCount: number;
  onSelectRun(runId: string): void;
  onPrev(): void;
  onNext(): void;
  onInspect(run: FactoryRun): void;
  onShowAll(): void;
}) {
  const { theme, host, navigation } = props;
  const { colors } = theme;
  const openWorkspace = useOpenWorkspaceBoard(run, host.id, navigation);
  const location = formatDetailSubtitle(run);

  return (
    <View style={factoryStyles.stack}>
      {queue.length > 1 && (
        <View style={[factoryStyles.row, { justifyContent: "space-between", gap: 8 }]}>
          <View style={[factoryStyles.row, { gap: 8 }]}>
            <FactoryTag theme={theme} icon="ShieldCheck" tone="warning"
              label={`${IMPERIAL_COPY.pending} ${currentIndex + 1} / ${queue.length}`} />
            <View style={[factoryStyles.row, { gap: 5 }]}>
              {queue.map((item, index) => {
                const active = index === currentIndex;
                return (
                  <Pressable
                    key={item.id}
                    accessibilityRole="button"
                    accessibilityLabel={`${IMPERIAL_COPY.pending} ${index + 1}：${runTitle(item)}`}
                    accessibilityState={{ selected: active }}
                    hitSlop={4}
                    onPress={() => onSelectRun(item.id)}
                    style={({ pressed }) => ({
                      width: active ? 20 : 8,
                      height: 8,
                      borderRadius: 4,
                      backgroundColor: active ? colors.statusWarning : colors.border,
                      opacity: pressed ? 0.7 : 1,
                    })}
                  />
                );
              })}
            </View>
          </View>
          <View style={[factoryStyles.row, { gap: 2 }]}>
            <FactoryGhostButton theme={theme} label={`‹ ${IMPERIAL_COPY.prev}`}
              disabled={currentIndex <= 0} onPress={onPrev} />
            <FactoryGhostButton theme={theme} label={`${IMPERIAL_COPY.next} ›`}
              disabled={currentIndex >= queue.length - 1} onPress={onNext} />
          </View>
        </View>
      )}

      <View style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
      }}>
        <View style={{ flex: 1, minWidth: 200, gap: 2 }}>
          {location ? <FactoryText theme={theme} kind="small" tone="muted" lines={1}>{location}</FactoryText> : null}
          <FactoryText theme={theme} kind="title" lines={2}>{runTitle(run)}</FactoryText>
        </View>
        <View style={[factoryStyles.row, { gap: 4 }]}>
          <FactoryGhostButton theme={theme} icon="FileText" label={IMPERIAL_COPY.ctaBoard}
            onPress={() => onInspect(run)} />
          {!workspaceArchived && (
            <FactoryGhostButton theme={theme} icon="FolderOpen" label={IMPERIAL_COPY.openWorkspace} onPress={openWorkspace} />
          )}
        </View>
      </View>

      <FactoryErrorBoundary theme={theme} key={run.id + ":desk"} label={IMPERIAL_COPY.pending}>
        <FactoryUrgentActions
          props={props}
          run={run}
          readOnly={readOnly}
          overview
          workspaceArchived={workspaceArchived}
        />
      </FactoryErrorBoundary>

      {runningCount > 0 && (
        <View style={[factoryStyles.row, { justifyContent: "space-between", paddingHorizontal: 2 }]}>
          <FactoryText theme={theme} kind="small" tone="muted">另有 {runningCount} 项差事司局督办中</FactoryText>
          <FactoryGhostButton theme={theme} label={`查看${IMPERIAL_COPY.all}`} onPress={onShowAll} />
        </View>
      )}
    </View>
  );
}

function DeskEmptyView({ theme, compact, runningList, totalRuns, onInspect, onShowAll }: {
  theme: FactoryTheme;
  compact: boolean;
  runningList: readonly FactoryRun[];
  totalRuns: number;
  onInspect(run: FactoryRun): void;
  onShowAll(): void;
}) {
  const { colors } = theme;
  return (
    <FactoryCard theme={theme} compact={compact} tone="success">
      <View style={factoryStyles.row}>
        <Icon name="Check" size={18} color={colors.statusSuccess} />
        <FactoryText theme={theme} kind="title">{IMPERIAL_COPY.emptyTitle}</FactoryText>
      </View>
      <FactoryText theme={theme} tone="muted">
        {runningList.length > 0
          ? `尚有 ${runningList.length} 项差事正在司局自动推进，遇关隘再报御前。`
          : "暂无待批奏折，可在工作区打开「软件工厂」发起新差事。"}
      </FactoryText>
      {runningList.length > 0 && (
        <View style={{ gap: 6 }}>
          {runningList.map(run => {
            const progress = runProgressFraction(run);
            const stageRole = `${stageTitle(run, run.currentStageId)} · ${FACTORY_ROLE_LABELS[run.currentRole]}`;
            return (
              <View key={run.id} style={{
                flexDirection: "row",
                flexWrap: compact ? "wrap" : "nowrap",
                alignItems: "center",
                gap: 8,
                paddingHorizontal: 10,
                paddingVertical: 8,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface0,
              }}>
                <View style={{ flex: 1, minWidth: 160, gap: 2 }}>
                  <FactoryText theme={theme} lines={1}>{runTitle(run)}</FactoryText>
                  <FactoryText theme={theme} kind="small" tone="muted" lines={1}>{stageRole}</FactoryText>
                </View>
                <View style={{ width: compact ? "100%" : 120, flexShrink: 0 }}>
                  <FactoryProgressBar theme={theme} ratio={progress.ratio}
                    tone={run.currentStageId === "rework" ? "warning" : "info"} />
                </View>
                <FactoryGhostButton theme={theme} icon="FileText" label={IMPERIAL_COPY.ctaBoard}
                  onPress={() => onInspect(run)} />
              </View>
            );
          })}
        </View>
      )}
      {totalRuns > 0 && (
        <View style={factoryStyles.row}>
          <FactoryButton theme={theme} size="sm" label={`查看${IMPERIAL_COPY.all}`} onPress={onShowAll} />
        </View>
      )}
    </FactoryCard>
  );
}

export function FactoryOverviewScreen(props: PluginScreenProps) {
  const { theme, layout, host } = props;
  const feed = useFactoryFeed();
  const { snapshot } = feed;
  const hosts = useHosts();
  const hostOnline = hosts.some(item => item.serverId === host.id && item.status === "online") ||
    feed.connectionState === "connected";
  const workspaceQuery = useMemo(() => ({ hosts: [host.id], where: isLiveWorkspace }), [host.id]);
  const liveWorkspaces = useWorkspaces(workspaceQuery);
  const activeWorkspaceIds = useMemo(() => new Set(liveWorkspaces.map(item => item.id)), [liveWorkspaces]);
  const paramRunId = props.params.runId?.trim() || null;
  const [trackedParam, setTrackedParam] = useState<string | null>(paramRunId);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(paramRunId);
  if (trackedParam !== paramRunId) {
    setTrackedParam(paramRunId);
    setSelectedRunId(paramRunId);
  }
  const [mode, setMode] = useState<OverviewMode>("desk");
  const [deskRunId, setDeskRunId] = useState<string | null>(null);
  const [showToolbar, setShowToolbar] = useState(false);
  const [filter, setFilter] = useState<OverviewFilterState>(DEFAULT_OVERVIEW_FILTER);
  const [managing, setManaging] = useState(false);
  const [selectedRunIds, setSelectedRunIds] = useState<string[]>([]);
  const [deleting, setDeleting] = useState(false);
  const deletingRef = useRef(false);
  const [collapsedOverrides, setCollapsedOverrides] = useState<Record<string, boolean>>({});
  const [groupLimits, setGroupLimits] = useState<Record<string, number>>({});
  const requestDelete = useRpc(factoryDeleteRunsRpc);
  const toast = useToast();
  const runs = snapshot?.runs ?? [];
  const selectedRun = selectedRunId ? runs.find(run => run.id === selectedRunId) ?? null : null;
  const readOnly = factoryReadOnly(feed);
  const counts = summarizeOverviewCounts(runs, activeWorkspaceIds, hostOnline);
  const queue = attentionQueueRuns(runs);
  const runningList = activeRunningRuns(runs);
  const rawDeskIndex = deskRunId ? queue.findIndex(run => run.id === deskRunId) : -1;
  const nextDeskId = rawDeskIndex >= 0 ? deskRunId : (queue[0]?.id ?? null);
  if (deskRunId !== nextDeskId) setDeskRunId(nextDeskId);
  const currentDeskIndex = rawDeskIndex >= 0 ? rawDeskIndex : 0;
  const currentDeskRun = queue[currentDeskIndex] ?? null;
  const autoExitManaging = managing && !deleting && (counts.deletable === 0 || readOnly);
  if (autoExitManaging) {
    setManaging(false);
    if (selectedRunIds.length) setSelectedRunIds([]);
  }
  const activeFilters = hasActiveOverviewFilters(filter);
  const toolbarExpanded = showToolbar || managing;
  const activeFilterSummary = activeFilters && !toolbarExpanded ? formatActiveFilterSummary(filter) : "";
  const filteredRuns = filterAndSortOverviewRuns(runs, filter, activeWorkspaceIds, hostOnline);
  const groups = groupOverviewRuns(filteredRuns, filter.groupBy);
  const deletableIds = new Set(deletableRunIds(filteredRuns));
  const selectedIds = new Set(selectedRunIds.filter(id => deletableIds.has(id)));
  if (!autoExitManaging && selectedIds.size !== selectedRunIds.length) setSelectedRunIds([...selectedIds]);
  const detailBackLabel = mode === "desk" ? "返回案头" : "返回卷宗";

  function openRun(runId: string | null) {
    setSelectedRunId(runId);
    feed.openOverview(runId ?? undefined);
  }

  function resetFilter() {
    setFilter(DEFAULT_OVERVIEW_FILTER);
  }

  function reviewOnDesk(run: FactoryRun) {
    setDeskRunId(run.id);
    setMode("desk");
  }

  function showAllArchive(status: OverviewFilterState["status"] = "all") {
    setFilter(current => ({ ...current, status }));
    setMode("all");
  }

  function selectStatusCounter(status: "active" | "completed") {
    setFilter(current => ({
      ...current,
      status: mode === "all" && current.status === status ? "all" : status,
    }));
    setMode("all");
  }

  function toggleSelect(runId: string) {
    if (!managing || readOnly || deletingRef.current || !deletableIds.has(runId)) return;
    setSelectedRunIds(ids => toggleSelectedRunId(ids, runId));
  }

  async function deleteRuns(runIds: string[]) {
    if (readOnly || deletingRef.current || !runIds.length || !runIds.every(id => deletableIds.has(id))) return;
    deletingRef.current = true;
    setDeleting(true);
    try {
      const result = await requestDelete({ runIds });
      feed.removeRuns(result.deletedIds);
      const deleted = new Set(result.deletedIds);
      setSelectedRunIds(ids => ids.filter(id => !deleted.has(id)));
      const skipped = result.skippedIds.length;
      toast.show(`已清理 ${deleted.size} 份历史记录${skipped ? `，跳过 ${skipped} 份` : ""}`, {
        variant: skipped ? "warning" : "success",
      });
    } catch (error) {
      toast.error(error instanceof Error ? `清理历史记录失败：${error.message}` : "清理历史记录失败");
      void feed.refreshFactoryFeed();
    } finally {
      deletingRef.current = false;
      setDeleting(false);
    }
  }

  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={{
      padding: layout.compact ? 12 : 20, width: "100%", maxWidth: 1280, alignSelf: "center", gap: 16,
    }}>
      <FactoryNotices theme={theme} feed={feed} />
      {snapshot && selectedRunId ? (
        selectedRun ? (
          <OverviewRunDetail
            key={selectedRun.id}
            props={props}
            run={selectedRun}
            snapshot={snapshot}
            readOnly={readOnly}
            workspaceArchived={isRunWorkspaceArchived(selectedRun.workspaceId, activeWorkspaceIds, hostOnline)}
            backLabel={detailBackLabel}
            onBack={() => openRun(null)}
          />
        ) : (
          <FactoryCard theme={theme} compact={layout.compact} tone="warning">
            <FactoryText theme={theme} tone="warning">未找到对应的流水线记录（可能已被历史保留上限清理）。</FactoryText>
            <FactoryButton theme={theme} icon="ArrowLeft" label={detailBackLabel} onPress={() => openRun(null)} />
          </FactoryCard>
        )
      ) : snapshot ? (
        <>
          <FactoryCard theme={theme} compact>
            <View style={[factoryStyles.row, { justifyContent: "space-between", gap: 10 }]}>
              <View style={[factoryStyles.row, { gap: 6 }]}>
                <StatusCounter
                  theme={theme}
                  label={IMPERIAL_COPY.pending}
                  count={counts.attention}
                  warning={counts.attention > 0}
                  active={mode === "desk"}
                  onPress={() => setMode("desk")}
                />
                <StatusCounter
                  theme={theme}
                  label={IMPERIAL_COPY.running}
                  count={counts.active}
                  active={mode === "all" && filter.status === "active"}
                  onPress={() => selectStatusCounter("active")}
                />
                <StatusCounter
                  theme={theme}
                  label={IMPERIAL_COPY.done}
                  count={counts.completed}
                  active={mode === "all" && filter.status === "completed"}
                  onPress={() => selectStatusCounter("completed")}
                />
              </View>
              <ModeSwitch theme={theme} mode={mode} onChange={setMode} />
            </View>
          </FactoryCard>

          {mode === "desk" ? (
            currentDeskRun ? (
              <DeskMemorialView
                key={currentDeskRun.id}
                props={props}
                run={currentDeskRun}
                queue={queue}
                currentIndex={currentDeskIndex}
                readOnly={readOnly}
                workspaceArchived={isRunWorkspaceArchived(currentDeskRun.workspaceId, activeWorkspaceIds, hostOnline)}
                runningCount={runningList.length}
                onSelectRun={setDeskRunId}
                onPrev={() => setDeskRunId(queue[currentDeskIndex - 1]?.id ?? null)}
                onNext={() => setDeskRunId(queue[currentDeskIndex + 1]?.id ?? null)}
                onInspect={run => openRun(run.id)}
                onShowAll={() => showAllArchive("all")}
              />
            ) : (
              <DeskEmptyView
                theme={theme}
                compact={layout.compact}
                runningList={runningList}
                totalRuns={runs.length}
                onInspect={run => openRun(run.id)}
                onShowAll={() => showAllArchive("all")}
              />
            )
          ) : (
            <>
              {runs.length === 0 && (
                <FactoryText theme={theme} tone="muted">
                  暂无流水线。在工作区中打开「软件工厂」开始任务。
                </FactoryText>
              )}
              {runs.length > 0 && (
                <View style={[factoryStyles.row, { justifyContent: "space-between", paddingHorizontal: 2 }]}>
                  <FactoryText theme={theme} kind="small" tone="muted">
                    {activeFilters
                      ? `显示 ${filteredRuns.length} / ${counts.total} 份${activeFilterSummary ? ` · ${activeFilterSummary}` : ""}`
                      : `共 ${counts.total} 份卷宗`}
                  </FactoryText>
                  <View style={[factoryStyles.row, { gap: 4 }]}>
                    {activeFilters && <FactoryGhostButton theme={theme} label="重置筛选" onPress={resetFilter} />}
                    <FactoryGhostButton
                      theme={theme}
                      icon="Search"
                      active={toolbarExpanded}
                      disabled={managing}
                      label={`${IMPERIAL_COPY.filterToggle} ${toolbarExpanded ? "▴" : "▾"}`}
                      onPress={() => setShowToolbar(value => !value)}
                    />
                  </View>
                </View>
              )}
              {runs.length > 0 && toolbarExpanded && <FactoryOverviewToolbar
                theme={theme}
                layout={layout}
                counts={counts}
                filter={filter}
                deletableFilteredCount={deletableIds.size}
                managing={managing}
                selectedCount={selectedIds.size}
                deleting={deleting}
                readOnly={readOnly}
                onChangeFilter={patch => setFilter(current => ({ ...current, ...patch }))}
                onToggleManaging={() => {
                  setManaging(value => !value);
                  setSelectedRunIds([]);
                }}
                onSelectAllDeletable={() => setSelectedRunIds([...deletableIds])}
                onClearSelection={() => setSelectedRunIds([])}
                onDeleteSelected={() => void deleteRuns([...selectedIds])}
              />}
              {runs.length > 0 && filteredRuns.length === 0 && (
                <FactoryCard theme={theme} compact={layout.compact}>
                  <FactoryText theme={theme} kind="title">没有匹配的流水线记录</FactoryText>
                  <FactoryButton theme={theme} label="重置筛选" onPress={resetFilter} />
                </FactoryCard>
              )}
              {groups.map(group => {
                const key = `${filter.groupBy}:${group.key}`;
                return <FactoryOverviewSection
                  key={key}
                  screenProps={props}
                  group={group}
                  activeWorkspaceIds={activeWorkspaceIds}
                  hostOnline={hostOnline}
                  density={filter.density}
                  readOnly={readOnly || deleting}
                  managing={managing}
                  selectedIds={selectedIds}
                  collapsed={collapsedOverrides[key] ?? group.defaultCollapsed}
                  visibleLimit={groupLimits[key] ?? INITIAL_GROUP_LIMIT}
                  hideRedundantStatusTag={filter.groupBy === "status" && (group.key === "completed" || group.key === "canceled")}
                  onToggleCollapse={() => setCollapsedOverrides(current => ({
                    ...current, [key]: !(current[key] ?? group.defaultCollapsed),
                  }))}
                  onShowMore={() => setGroupLimits(current => ({
                    ...current, [key]: (current[key] ?? INITIAL_GROUP_LIMIT) + 20,
                  }))}
                  onInspect={run => openRun(run.id)}
                  onReviewOnDesk={reviewOnDesk}
                  onToggleSelect={toggleSelect}
                  onDeleteRun={runId => deleteRuns([runId])}
                />;
              })}
            </>
          )}
        </>
      ) : null}
    </ScrollView>
  );
}
