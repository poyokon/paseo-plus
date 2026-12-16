import { centers, ManagementView, type Center as OverviewMode } from "./management";
import {
  useHosts, useRpc, useWorkspaceLayout, useWorkspaces,
  type PluginScreenProps, type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo, useRef, useState } from "react";
import { View } from "react-native";
import {
  FACTORY_ROLE_LABELS, factoryDeleteRunsRpc, FACTORY_SCREEN_ID,
  type FactoryOverviewSnapshot, type FactoryRun,
} from "../../shared/factory";
import {
  FactoryButton, FactoryCard, FactoryErrorBoundary, FactoryGhostButton, FactoryNotices,
  FactoryProgressBar, factoryReadOnly, factoryStyles, FactoryTag, FactoryText, type FactoryTheme,
} from "./ui";
import {
  formatDetailSubtitle, FACTORY_COPY, isRunWorkspaceArchived, needsUserAttention, runProgressFraction, runTitle,
  stageTitle,
} from "./model";
import {
  activeRunningRuns, attentionQueueRuns, DEFAULT_OVERVIEW_FILTER, deletableRunIds,
  filterAndSortOverviewRuns, groupOverviewRuns, hasActiveOverviewFilters,
  deletionSnapshot, summarizeOverviewCounts, toggleSelectedRunId, type OverviewFilterState,
} from "./overview-model";
import { FactoryOverviewSection } from "./overview-row";
import { FactoryOverviewToolbar } from "./overview-toolbar";
import { FactoryRunRecordDetail, FactoryUrgentActions } from "./panel";
import { openFactoryPanel, useFactoryFeed, useFactoryFeedReader, useFactorySnapshot } from "./store";



const INITIAL_GROUP_LIMIT = 10;
const isLiveWorkspace = (item: { readonly archivingAt: string | null }) => !item.archivingAt;

const STATUS_FILTER_LABELS: Record<Exclude<OverviewFilterState["status"], "all">, string> = {
  attention: FACTORY_COPY.pending,
  active: FACTORY_COPY.running,
  completed: FACTORY_COPY.done,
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
        {!workspaceArchived && <FactoryButton theme={theme} icon="FolderOpen" label={FACTORY_COPY.openWorkspace} onPress={openWorkspace} />}
      </View>
      <FactoryRunRecordDetail props={props} run={run} snapshot={snapshot} readOnly={readOnly} overview workspaceArchived={workspaceArchived} />
    </View>
  );
}

function ModeSwitch({ theme, mode, count, onChange }: {
  theme: FactoryTheme;
  mode: OverviewMode;
  count: number;
  onChange(mode: OverviewMode): void;
}) {
  return <View style={factoryStyles.row}>
    {(Object.keys(centers) as OverviewMode[]).map(key => <FactoryGhostButton key={key} theme={theme}
      active={mode === key} label={centers[key] + (key === "desk" ? " " + count : "")} onPress={() => onChange(key)} />)}
  </View>;
}

function PendingTaskView({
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
  const [queueOpen, setQueueOpen] = useState(false);

  return (
    <View style={factoryStyles.stack}>
      {queue.length > 1 && (
        <View style={[factoryStyles.row, { justifyContent: "space-between", gap: 8 }]}>
          <FactoryButton theme={theme} size="sm" icon={queueOpen ? "ChevronUp" : "ChevronDown"}
            expanded={queueOpen} onPress={() => setQueueOpen(open => !open)}
            label={`待处理 ${currentIndex + 1} / ${queue.length}`} />
          <View style={[factoryStyles.row, { gap: 2 }]}>
            <FactoryGhostButton theme={theme} label={`‹ ${FACTORY_COPY.prev}`}
              disabled={currentIndex <= 0} onPress={onPrev} />
            <FactoryGhostButton theme={theme} label={`${FACTORY_COPY.next} ›`}
              disabled={currentIndex >= queue.length - 1} onPress={onNext} />
          </View>
        </View>
      )}

      {queue.length > 1 && queueOpen && (
        <ScrollView nestedScrollEnabled style={{ maxHeight: 224 }} contentContainerStyle={{ gap: 4 }}>
          {queue.map((item, index) => (
            <FactoryButton key={item.id} theme={theme} selected={index === currentIndex}
              label={`${index + 1} · ${runTitle(item)}`}
              onPress={() => { setQueueOpen(false); onSelectRun(item.id); }} />
          ))}
        </ScrollView>
      )}
      <View style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 12,
        backgroundColor: colors.surface1,
      }}>
        <View style={{ flex: 1, minWidth: 200, gap: 2 }}>
          {location ? <FactoryText theme={theme} kind="small" tone="muted" lines={1}>{location}</FactoryText> : null}
          <FactoryText theme={theme} kind="title" lines={2}>{runTitle(run)}</FactoryText>
        </View>
        <View style={[factoryStyles.row, { gap: 4 }]}>
          <FactoryGhostButton theme={theme} icon="FileText" label={FACTORY_COPY.ctaBoard}
            onPress={() => onInspect(run)} />
          {!workspaceArchived && (
            <FactoryGhostButton theme={theme} icon="FolderOpen" label={FACTORY_COPY.openWorkspace} onPress={openWorkspace} />
          )}
        </View>
      </View>

      <FactoryErrorBoundary theme={theme} key={run.id + ":desk"} label={FACTORY_COPY.pending}>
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
          <FactoryText theme={theme} kind="small" tone="muted">另有 {runningCount} 项任务正在进行</FactoryText>
          <FactoryGhostButton theme={theme} label={`查看${FACTORY_COPY.all}`} onPress={onShowAll} />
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
        <FactoryText theme={theme} kind="title">{FACTORY_COPY.emptyTitle}</FactoryText>
      </View>
      <FactoryText theme={theme} tone="muted">
        {runningList.length > 0
          ? `${runningList.length} 项任务正在进行，需要确认时会显示在这里。`
          : "在工作区打开「软件工厂」即可新建任务。"}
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
                <FactoryGhostButton theme={theme} icon="FileText" label={FACTORY_COPY.ctaBoard}
                  onPress={() => onInspect(run)} />
              </View>
            );
          })}
        </View>
      )}
      {totalRuns > 0 && (
        <View style={factoryStyles.row}>
          <FactoryButton theme={theme} size="sm" label={`查看${FACTORY_COPY.all}`} onPress={onShowAll} />
        </View>
      )}
    </FactoryCard>
  );
}

export function FactoryOverviewScreen(props: PluginScreenProps) {
  const { theme, layout, host } = props;
  const feed = useFactoryFeed();
  const readFeed = useFactoryFeedReader();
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
  const [mode, setMode] = useState<OverviewMode>(paramRunId ? "all" : "home");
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
  const detailBackLabel = "返回" + centers[mode];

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

  async function deleteRuns(runIds: string[], confirmation = deletionSnapshot(filteredRuns, runIds, readOnly)) {
    if (!confirmation || readOnly || deletingRef.current || !runIds.every(id => deletableIds.has(id))) return;
    const latest = readFeed();
    if (confirmation !== deletionSnapshot(latest.snapshot?.runs ?? [], runIds, factoryReadOnly(latest))) {
      toast.show("记录或连接状态已变化，请重新确认清理。", { variant: "warning" });
      return;
    }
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
            <FactoryText theme={theme} kind="title">软件工厂管理中心</FactoryText>
            <View style={[factoryStyles.row, { justifyContent: "space-between", gap: 10 }]}>
              <ModeSwitch theme={theme} mode={mode} count={counts.attention} onChange={next => {
                if (deleting) return;
                if (next !== "all") { setManaging(false); setSelectedRunIds([]); }
                setMode(next);
              }} />
              <View style={factoryStyles.row}>
                <FactoryGhostButton theme={theme} label={`${FACTORY_COPY.running}  ${counts.active}`}
                  active={mode === "all" && filter.status === "active"} onPress={() => selectStatusCounter("active")} />
                <FactoryGhostButton theme={theme} label={`${FACTORY_COPY.done}  ${counts.completed}`}
                  active={mode === "all" && filter.status === "completed"} onPress={() => selectStatusCounter("completed")} />
              </View>
            </View>
          </FactoryCard>

          {mode !== "desk" && mode !== "all" ? (
            <FactoryErrorBoundary theme={theme} label={centers[mode]} key={mode}>
              <ManagementView props={props} snapshot={snapshot} mode={mode} readOnly={readOnly || !hostOnline || deleting}
                archived={id => isRunWorkspaceArchived(id, activeWorkspaceIds, hostOnline)} inspect={openRun} />
            </FactoryErrorBoundary>
          ) : mode === "desk" ? (
            currentDeskRun ? (
              <PendingTaskView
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
                      ? `显示 ${filteredRuns.length} / ${counts.total} 项${activeFilterSummary ? ` · ${activeFilterSummary}` : ""}`
                      : `共 ${counts.total} 项任务`}
                  </FactoryText>
                  <View style={[factoryStyles.row, { gap: 4 }]}>
                    {activeFilters && <FactoryGhostButton theme={theme} label="重置筛选" onPress={resetFilter} />}
                    <FactoryGhostButton
                      theme={theme}
                      icon="Search"
                      active={toolbarExpanded}
                      disabled={managing}
                      label={`${FACTORY_COPY.filterToggle} ${toolbarExpanded ? "▴" : "▾"}`}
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
                selectionKey={deletionSnapshot(filteredRuns, selectedRunIds, readOnly)}
                deleting={deleting}
                readOnly={readOnly}
                onChangeFilter={patch => setFilter(current => ({ ...current, ...patch }))}
                onToggleManaging={() => {
                  setManaging(value => !value);
                  setSelectedRunIds([]);
                }}
                onSelectAllDeletable={() => setSelectedRunIds([...deletableIds])}
                onClearSelection={() => setSelectedRunIds([])}
                onDeleteSelected={key => {
                  if (managing && key === deletionSnapshot(filteredRuns, selectedRunIds, readOnly)) {
                    void deleteRuns([...selectedIds], key);
                  }
                }}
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
