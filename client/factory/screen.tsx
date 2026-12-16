import {
  useHosts, useRpc, useSettings, useWorkspace, useWorkspaceLayout, useWorkspaces,
  type PluginScreenProps, type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import {
  appointedProfile, effectiveAppointment, factoryDeleteRunsRpc, FACTORY_SCREEN_ID,
  FactorySettingsSchema, factorySettings,
  type FactoryOverviewSnapshot, type FactoryRun, type FactorySettings,
} from "../../shared/factory";
import { SearchField, SegmentedControl } from "../ui/primitives";
import { radius, space } from "../ui/tokens";
import {
  FACTORY_COPY, isActiveRun, isRunWorkspaceArchived, needsUserAttention, newestRunsFirst,
} from "./model";
import {
  attentionQueueRuns, DEFAULT_OVERVIEW_FILTER, deletableRunIds, deletionSnapshot,
  filterAndSortOverviewRuns, groupOverviewRuns, hasActiveOverviewFilters,
  summarizeOverviewCounts, toggleSelectedRunId, workbenchActiveRuns,
  type OverviewFilterState,
} from "./overview-model";
import { FactoryOverviewSection, FactoryWorkbenchRow } from "./overview-row";
import { FactoryOverviewToolbar } from "./overview-toolbar";
import { FactoryRunWorkspace } from "./run-workspace";
import { FactorySettingsScreen } from "./settings-screen";
import { FactoryStartForm } from "./start-form";
import { openFactoryPanel, useFactoryFeed, useFactoryFeedReader, useFactorySnapshot } from "./store";
import {
  FactoryButton, FactoryCard, FactoryErrorBoundary, FactoryGhostButton, FactoryNotices,
  factoryReadOnly, factoryStyles, FactoryTag, FactoryText, type FactoryTheme,
} from "./ui";

type OverviewMode = "workbench" | "all";

const INITIAL_GROUP_LIMIT = 10;
const WIDE_WORKBENCH_MIN_WIDTH = 840;
const defaultSettings = FactorySettingsSchema.parse({});
const isLiveWorkspace = (item: { readonly archivingAt: string | null }) => !item.archivingAt;

const STATUS_FILTER_LABELS: Record<Exclude<OverviewFilterState["status"], "all">, string> = {
  attention: FACTORY_COPY.pending,
  active: FACTORY_COPY.running,
  completed: FACTORY_COPY.done,
  canceled: "已终止",
};

export function isWideWorkbench(compact: boolean, width: number): boolean {
  return !compact && Number.isFinite(width) && width >= WIDE_WORKBENCH_MIN_WIDTH;
}

export function pickDefaultWorkbenchRun(runs: readonly FactoryRun[]): FactoryRun | null {
  const attention = attentionQueueRuns(runs)[0];
  if (attention) return attention;
  const active = workbenchActiveRuns(runs)[0];
  if (active) return active;
  const completed = runs.filter(run => run.status === "completed").sort(newestRunsFirst)[0];
  if (completed) return completed;
  return runs[0] ?? null;
}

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

function formatWorkspaceOptionLabel(
  workspace: { readonly projectDisplayName: string; readonly name: string } | null,
  fallbackId: string,
  busy: boolean,
): string {
  const project = workspace?.projectDisplayName.trim() ?? "";
  const name = workspace?.name.trim() ?? "";
  const base = project && name && name !== project ? `${project} · ${name}` : project || name || fallbackId.slice(0, 8);
  return busy ? `${base}（进行中）` : base;
}

function WorkspaceOptionChip({
  theme, workspaceId, selected, busy, onSelect,
}: {
  theme: FactoryTheme;
  workspaceId: string;
  selected: boolean;
  busy: boolean;
  onSelect(): void;
}) {
  const workspace = useWorkspace(workspaceId);
  return (
    <FactoryButton
      theme={theme}
      size="sm"
      variant="ghost"
      selected={selected}
      label={formatWorkspaceOptionLabel(workspace, workspaceId, busy)}
      onPress={onSelect}
    />
  );
}

function NewTaskWorkspaceForm({
  theme, layout, workspaceId, snapshot, settings, blockedReason, onStarted,
}: {
  theme: FactoryTheme;
  layout: PluginScreenProps["layout"];
  workspaceId: string;
  snapshot: FactoryOverviewSnapshot | null;
  settings: FactorySettings;
  blockedReason: string | null;
  onStarted(run: FactoryRun): void;
}) {
  const projectId = useWorkspace(workspaceId, item => item.projectId);
  const testerAppointment = effectiveAppointment(snapshot?.appointments ?? [], "tester", {
    id: "",
    projectId: projectId ?? undefined,
  });
  const testerProfile = testerAppointment
    ? appointedProfile(testerAppointment, snapshot?.profiles ?? []) ?? undefined
    : snapshot?.profiles.find(profile => profile.id === snapshot?.roleBindings.tester);
  return (
    <FactoryStartForm
      key={workspaceId}
      theme={theme}
      layout={layout}
      workspaceId={workspaceId}
      tester={testerProfile}
      settings={settings}
      blocked={Boolean(blockedReason)}
      onStarted={onStarted}
    />
  );
}

export function FactorySidebarItem({ theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  const snapshot = useFactorySnapshot();
  const gates = snapshot?.runs.filter(needsUserAttention).length ?? 0;
  return (
    <SidebarRow
      icon="Factory"
      label="软件工厂"
      active={currentScreen?.screenId === FACTORY_SCREEN_ID}
      onPress={() => openScreen({ screenId: FACTORY_SCREEN_ID })}
      trailing={gates > 0 ? <FactoryTag theme={theme} label={String(gates)} icon="ShieldCheck" tone="warning" /> : null}
    />
  );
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

function WorkspaceRunPane({
  props, run, snapshot, readOnly, workspaceArchived,
}: {
  props: PluginScreenProps;
  run: FactoryRun;
  snapshot: FactoryOverviewSnapshot;
  readOnly: boolean;
  workspaceArchived: boolean;
}) {
  const openWorkspace = useOpenWorkspaceBoard(run, props.host.id, props.navigation);
  return (
    <FactoryErrorBoundary theme={props.theme} key={run.id} label="任务工作区">
      <FactoryRunWorkspace
        props={props}
        run={run}
        snapshot={snapshot}
        readOnly={readOnly}
        overview
        workspaceArchived={workspaceArchived}
        onOpenWorkspace={workspaceArchived ? undefined : openWorkspace}
      />
    </FactoryErrorBoundary>
  );
}

function ArchiveFooterRow({
  theme, completedCount, canceledCount, onPress, borderedTop = false,
}: {
  theme: FactoryTheme;
  completedCount: number;
  canceledCount: number;
  onPress(): void;
  borderedTop?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`查看归档任务，已完成 ${completedCount}，已终止 ${canceledCount}`}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 44,
        paddingHorizontal: 14,
        paddingVertical: 10,
        borderTopWidth: borderedTop ? 1 : 0,
        borderTopColor: theme.colors.border,
        borderWidth: borderedTop ? 0 : 1,
        borderColor: theme.colors.border,
        borderRadius: borderedTop ? 0 : radius.medium,
        backgroundColor: theme.colors.surface1,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: space.sm,
        opacity: pressed ? 0.72 : 1,
      })}
    >
      <View style={[factoryStyles.row, { gap: space.sm }]}>
        <Icon name="Archive" size={14} color={theme.colors.foregroundMuted} />
        <FactoryText theme={theme} kind="small" tone="muted">
          已完成 {completedCount} · 已终止 {canceledCount}
        </FactoryText>
      </View>
      <Icon name="ChevronRight" size={16} color={theme.colors.foregroundMuted} />
    </Pressable>
  );
}

function WorkbenchEmptyState({
  theme, onCreate,
}: {
  theme: FactoryTheme;
  onCreate(): void;
}) {
  return (
    <View style={{
      alignItems: "center",
      justifyContent: "center",
      paddingVertical: 64,
      paddingHorizontal: 24,
      gap: 12,
    }}>
      <Icon name="Factory" size={28} color={theme.colors.foregroundMuted} />
      <FactoryText theme={theme} kind="heading">软件工厂准备就绪</FactoryText>
      <FactoryText theme={theme} tone="muted">
        新建任务后会自动推进需求拆解、实现与验证，需要你拍板时会优先展示在这里。
      </FactoryText>
      <View style={{ marginTop: 4 }}>
        <FactoryButton theme={theme} variant="primary" icon="Plus" label="新建任务" onPress={onCreate} />
      </View>
    </View>
  );
}

function QueueSectionHeader({
  theme, title, count, tone,
}: {
  theme: FactoryTheme;
  title: string;
  count: number;
  tone: "warning" | "muted";
}) {
  return (
    <View style={[factoryStyles.row, { justifyContent: "space-between", paddingHorizontal: 4 }]}>
      <FactoryText theme={theme} kind="small" tone={tone}>{title}</FactoryText>
      <FactoryTag theme={theme} label={String(count)} tone={tone} />
    </View>
  );
}

export function FactoryOverviewScreen(props: PluginScreenProps) {
  const { theme, layout, host } = props;
  const feed = useFactoryFeed();
  const readFeed = useFactoryFeedReader();
  const { snapshot } = feed;
  const settings = useSettings(factorySettings);
  const settingsValues = settings.status === "ready" ? settings.values : defaultSettings;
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
  const [mode, setMode] = useState<OverviewMode>("workbench");
  const [containerWidth, setContainerWidth] = useState(0);
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [startWorkspaceId, setStartWorkspaceId] = useState<string | null>(null);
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
  const readOnly = factoryReadOnly(feed);
  const wide = isWideWorkbench(layout.compact, containerWidth);
  const counts = summarizeOverviewCounts(runs, activeWorkspaceIds, hostOnline);
  const hasWorkbenchSearch = Boolean(filter.query.trim());
  const workbenchScopeRuns = hasWorkbenchSearch
    ? filterAndSortOverviewRuns(runs, { ...DEFAULT_OVERVIEW_FILTER, query: filter.query }, activeWorkspaceIds, hostOnline)
    : runs;
  const attentionList = attentionQueueRuns(workbenchScopeRuns);
  const activeList = workbenchActiveRuns(workbenchScopeRuns);
  const workbenchQueue = [...attentionList, ...activeList];
  const selectedRun = selectedRunId ? runs.find(run => run.id === selectedRunId) ?? null : null;
  const missingParamRun = Boolean(paramRunId && selectedRunId === paramRunId && !selectedRun);
  const narrowDetailRun = selectedRunId
    ? (mode === "workbench" && hasWorkbenchSearch
      ? workbenchQueue.find(run => run.id === selectedRunId) ?? null
      : selectedRun)
    : null;
  const showNarrowDetail = Boolean(snapshot && !wide && (narrowDetailRun || missingParamRun));
  const activeRun = hasWorkbenchSearch
    ? (selectedRunId ? workbenchQueue.find(run => run.id === selectedRunId) ?? null : null) ?? workbenchQueue[0] ?? null
    : selectedRun ?? pickDefaultWorkbenchRun(runs);
  const autoExitManaging = managing && !deleting && (counts.deletable === 0 || readOnly);
  if (autoExitManaging) {
    setManaging(false);
    if (selectedRunIds.length) setSelectedRunIds([]);
  }
  const activeFilters = hasActiveOverviewFilters(filter);
  const activeFilterSummary = activeFilters ? formatActiveFilterSummary(filter) : "";
  const filteredRuns = filterAndSortOverviewRuns(runs, filter, activeWorkspaceIds, hostOnline);
  const groups = groupOverviewRuns(filteredRuns, filter.groupBy);
  const deletableIds = new Set(deletableRunIds(filteredRuns));
  const selectedIds = new Set(selectedRunIds.filter(id => deletableIds.has(id)));
  if (!autoExitManaging && selectedIds.size !== selectedRunIds.length) setSelectedRunIds([...selectedIds]);
  const modeOptions: readonly (readonly [OverviewMode, string])[] = [
    ["workbench", counts.attention > 0 ? `工作台 ${counts.attention}` : "工作台"],
    ["all", `全部任务 ${counts.total}`],
  ];
  const busyWorkspaceIds = new Set([
    ...runs.filter(isActiveRun).map(run => run.workspaceId),
    ...(snapshot?.unfinishedWorkers ?? []).map(worker => worker.workspaceId),
  ]);
  const defaultWorkspace = liveWorkspaces.find(item => !busyWorkspaceIds.has(item.id)) ?? liveWorkspaces[0] ?? null;
  const selectedWorkspace = startWorkspaceId
    ? liveWorkspaces.find(item => item.id === startWorkspaceId) ?? null
    : null;
  const startWorkspaceInvalid = Boolean(startWorkspaceId && !selectedWorkspace);
  const selectedWorkspaceBusy = Boolean(selectedWorkspace && busyWorkspaceIds.has(selectedWorkspace.id));
  const startBlockedReason = startWorkspaceInvalid
    ? "原选中的工作区已失效或已归档，请重新选择目标工作区后再启动。"
    : !selectedWorkspace
      ? "请先选择一个目标工作区。"
      : selectedWorkspaceBusy
        ? "该工作区已有在办任务，请切换其他工作区或等待当前任务结束。"
        : readOnly
          ? "只读期间无法启动任务。"
          : snapshot?.appointmentWarning ?? null;
  const hasNotice = !snapshot || readOnly || Boolean(feed.error || snapshot.appointmentWarning);

  function openRun(runId: string | null) {
    setSelectedRunId(runId);
    feed.openOverview(runId ?? undefined);
  }

  function focusRun(run: FactoryRun) {
    if (wide) {
      setSelectedRunId(run.id);
      if (hasWorkbenchSearch && !isActiveRun(run)) {
        setFilter(current => ({ ...current, query: "" }));
      }
      setMode("workbench");
      return;
    }
    openRun(run.id);
  }

  function openNewTask() {
    setStartWorkspaceId(defaultWorkspace?.id ?? null);
    setNewTaskOpen(true);
  }

  function syncSelectionForQuery(query: string) {
    const trimmed = query.trim();
    if (!trimmed) {
      if (!wide) setSelectedRunId(null);
      return;
    }
    if (selectedRunId) {
      const nextMatches = filterAndSortOverviewRuns(
        runs,
        { ...DEFAULT_OVERVIEW_FILTER, query },
        activeWorkspaceIds,
        hostOnline,
      );
      const nextQueue = [...attentionQueueRuns(nextMatches), ...workbenchActiveRuns(nextMatches)];
      if (!nextQueue.some(item => item.id === selectedRunId)) {
        setSelectedRunId(null);
      }
    }
  }

  function updateWorkbenchSearch(query: string) {
    setFilter(current => ({ ...current, query }));
    syncSelectionForQuery(query);
  }

  function resetFilter() {
    setFilter(DEFAULT_OVERVIEW_FILTER);
    if (!wide) setSelectedRunId(null);
  }

  function openArchiveView() {
    setFilter(current => ({ ...current, status: "all", groupBy: "status" }));
    setCollapsedOverrides(current => ({
      ...current,
      "status:completed": false,
      "status:canceled": false,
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
    <View
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      onLayout={event => {
        const nextWidth = Math.round(event.nativeEvent.layout.width);
        if (nextWidth > 0 && nextWidth !== containerWidth) setContainerWidth(nextWidth);
      }}
    >
      {snapshot && (
        <View style={{
          minHeight: 48,
          paddingHorizontal: layout.compact ? 12 : 18,
          paddingVertical: 6,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
        }}>
          <View style={[factoryStyles.row, { gap: 10 }]}>
            <View style={[factoryStyles.row, { gap: 6 }]}>
              <Icon name="Factory" size={16} color={theme.colors.accent} />
              <FactoryText theme={theme} kind="title">软件工厂</FactoryText>
            </View>
            <SegmentedControl
              theme={theme}
              options={modeOptions}
              value={mode}
              onChange={next => {
                if (deleting) return;
                if (next !== "all") {
                  setManaging(false);
                  setSelectedRunIds([]);
                }
                if (!wide) setSelectedRunId(null);
                else if (next === "workbench" && hasWorkbenchSearch && selectedRunId &&
                  !workbenchQueue.some(item => item.id === selectedRunId)) {
                  setSelectedRunId(null);
                }
                setMode(next);
              }}
            />
          </View>
          <View style={[factoryStyles.row, { gap: 8 }]}>
            {wide && mode === "workbench" && (
              <View style={{ width: 220 }}>
                <SearchField
                  theme={theme}
                  accessibilityLabel="搜索任务"
                  value={filter.query}
                  onChangeText={updateWorkbenchSearch}
                  placeholder="搜索任务、项目或 Issue"
                />
              </View>
            )}
            <FactoryButton theme={theme} size="sm" icon="Plus" label="新建任务" onPress={openNewTask} />
            <FactoryGhostButton
              theme={theme}
              icon="Settings"
              label=""
              accessibilityLabel="模型与设置"
              onPress={() => setSettingsOpen(true)}
            />
          </View>
        </View>
      )}

      {hasNotice && (
        <View style={{ paddingHorizontal: layout.compact ? 12 : 18, paddingTop: 12, gap: 8 }}>
          <FactoryNotices theme={theme} feed={feed} />
        </View>
      )}

      {showNarrowDetail ? (
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{
            padding: layout.compact ? 12 : 20,
            width: "100%",
            maxWidth: 1080,
            alignSelf: "center",
            gap: 14,
          }}
        >
          <View style={factoryStyles.row}>
            <FactoryButton
              theme={theme}
              size="sm"
              icon="ArrowLeft"
              label={mode === "all" ? "返回全部任务" : "返回工作台"}
              onPress={() => openRun(null)}
            />
          </View>
          {narrowDetailRun ? (
            <WorkspaceRunPane
              key={narrowDetailRun.id}
              props={props}
              run={narrowDetailRun}
              snapshot={snapshot!}
              readOnly={readOnly}
              workspaceArchived={isRunWorkspaceArchived(narrowDetailRun.workspaceId, activeWorkspaceIds, hostOnline)}
            />
          ) : (
            <FactoryCard theme={theme} compact={layout.compact} tone="warning">
              <FactoryText theme={theme} tone="warning">未找到对应的流水线记录（可能已被历史保留上限清理）。</FactoryText>
              <FactoryButton theme={theme} size="sm" icon="ArrowLeft" label="返回工作台" onPress={() => openRun(null)} />
            </FactoryCard>
          )}
        </ScrollView>
      ) : snapshot && mode === "workbench" ? (
        wide ? (
          <View style={{ flex: 1, flexDirection: "row", minHeight: 0 }}>
            <View style={{
              width: 320,
              borderRightWidth: 1,
              borderRightColor: theme.colors.border,
              backgroundColor: theme.colors.surface0,
              minHeight: 0,
            }}>
              <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12, gap: 14 }}>
                {attentionList.length > 0 && (
                  <View style={{ gap: 6 }}>
                    <QueueSectionHeader theme={theme} title="待我拍板" count={attentionList.length} tone="warning" />
                    {attentionList.map(run => (
                      <FactoryWorkbenchRow
                        key={run.id}
                        theme={theme}
                        run={run}
                        selected={run.id === activeRun?.id}
                        showAction={false}
                        onSelect={item => setSelectedRunId(item.id)}
                      />
                    ))}
                  </View>
                )}
                {activeList.length > 0 && (
                  <View style={{ gap: 6 }}>
                    <QueueSectionHeader theme={theme} title="进行中" count={activeList.length} tone="muted" />
                    {activeList.map(run => (
                      <FactoryWorkbenchRow
                        key={run.id}
                        theme={theme}
                        run={run}
                        selected={run.id === activeRun?.id}
                        showAction={false}
                        onSelect={item => setSelectedRunId(item.id)}
                      />
                    ))}
                  </View>
                )}
                {attentionList.length === 0 && activeList.length === 0 && (
                  <View style={{ paddingVertical: 20, paddingHorizontal: 8, gap: 8 }}>
                    <FactoryText theme={theme} kind="small" tone="muted">
                      {filter.query.trim()
                        ? "没有匹配的在办任务。"
                        : runs.length === 0
                          ? "暂无任务，点击右上角新建任务开始。"
                          : "当前无待拍板或进行中任务。"}
                    </FactoryText>
                    {filter.query.trim() ? (
                      <FactoryGhostButton
                        theme={theme}
                        label="清空搜索"
                        onPress={() => updateWorkbenchSearch("")}
                      />
                    ) : null}
                  </View>
                )}
              </ScrollView>
              <ArchiveFooterRow
                theme={theme}
                completedCount={counts.completed}
                canceledCount={counts.canceled}
                borderedTop
                onPress={openArchiveView}
              />
            </View>
            <ScrollView style={{ flex: 1, minWidth: 0 }} contentContainerStyle={{ padding: 20, gap: 16 }}>
              {runs.length === 0 ? (
                <WorkbenchEmptyState theme={theme} onCreate={openNewTask} />
              ) : hasWorkbenchSearch && !activeRun ? (
                <FactoryCard theme={theme} compact={layout.compact}>
                  <FactoryText theme={theme} kind="title">没有匹配的在办任务</FactoryText>
                  <FactoryText theme={theme} tone="muted">
                    「{filter.query.trim()}」在待拍板与进行中任务里没有匹配项。
                  </FactoryText>
                  <View style={factoryStyles.row}>
                    <FactoryButton
                      theme={theme}
                      size="sm"
                      label="清空搜索"
                      onPress={() => updateWorkbenchSearch("")}
                    />
                    <FactoryButton
                      theme={theme}
                      size="sm"
                      variant="primary"
                      label="在全部任务中搜索"
                      onPress={() => {
                        setFilter(current => ({ ...current, status: "all" }));
                        setMode("all");
                      }}
                    />
                  </View>
                </FactoryCard>
              ) : missingParamRun ? (
                <FactoryCard theme={theme} compact={layout.compact} tone="warning">
                  <FactoryText theme={theme} tone="warning">未找到对应的流水线记录（可能已被历史保留上限清理）。</FactoryText>
                  <FactoryButton theme={theme} size="sm" icon="ArrowLeft" label="返回工作台" onPress={() => openRun(null)} />
                </FactoryCard>
              ) : activeRun ? (
                <WorkspaceRunPane
                  key={activeRun.id}
                  props={props}
                  run={activeRun}
                  snapshot={snapshot}
                  readOnly={readOnly}
                  workspaceArchived={isRunWorkspaceArchived(activeRun.workspaceId, activeWorkspaceIds, hostOnline)}
                />
              ) : (
                <WorkbenchEmptyState theme={theme} onCreate={openNewTask} />
              )}
            </ScrollView>
          </View>
        ) : (
          <ScrollView
            style={{ flex: 1 }}
            contentContainerStyle={{
              padding: layout.compact ? 12 : 20,
              width: "100%",
              maxWidth: 960,
              alignSelf: "center",
              gap: 14,
            }}
          >
            {runs.length === 0 ? (
              <WorkbenchEmptyState theme={theme} onCreate={openNewTask} />
            ) : (
              <>
                <SearchField
                  theme={theme}
                  accessibilityLabel="搜索任务"
                  value={filter.query}
                  onChangeText={updateWorkbenchSearch}
                  placeholder="搜索任务、项目或 Issue"
                />
                {hasWorkbenchSearch && (
                  <View style={[factoryStyles.row, { justifyContent: "space-between", paddingHorizontal: 2 }]}>
                    <FactoryText theme={theme} kind="small" tone="muted">
                      搜索「{filter.query.trim()}」· 匹配 {workbenchQueue.length} 项在办任务
                    </FactoryText>
                    <FactoryGhostButton
                      theme={theme}
                      label="清空搜索"
                      onPress={() => updateWorkbenchSearch("")}
                    />
                  </View>
                )}
                {attentionList.length > 0 && (
                  <View style={{ gap: 6 }}>
                    <QueueSectionHeader theme={theme} title="待我拍板" count={attentionList.length} tone="warning" />
                    {attentionList.map(run => (
                      <FactoryWorkbenchRow
                        key={run.id}
                        theme={theme}
                        run={run}
                        selected={false}
                        showAction
                        onSelect={item => openRun(item.id)}
                        onReview={item => openRun(item.id)}
                      />
                    ))}
                  </View>
                )}
                {activeList.length > 0 && (
                  <View style={{ gap: 6 }}>
                    <QueueSectionHeader theme={theme} title="进行中" count={activeList.length} tone="muted" />
                    {activeList.map(run => (
                      <FactoryWorkbenchRow
                        key={run.id}
                        theme={theme}
                        run={run}
                        selected={false}
                        showAction
                        onSelect={item => openRun(item.id)}
                        onReview={item => openRun(item.id)}
                      />
                    ))}
                  </View>
                )}
                {attentionList.length === 0 && activeList.length === 0 && (
                  hasWorkbenchSearch ? (
                    <FactoryCard theme={theme} compact={layout.compact}>
                      <FactoryText theme={theme} kind="title">没有匹配的在办任务</FactoryText>
                      <FactoryText theme={theme} tone="muted">
                        「{filter.query.trim()}」在待拍板与进行中任务里没有匹配项。
                      </FactoryText>
                      <View style={factoryStyles.row}>
                        <FactoryButton
                          theme={theme}
                          size="sm"
                          label="清空搜索"
                          onPress={() => updateWorkbenchSearch("")}
                        />
                        <FactoryButton
                          theme={theme}
                          size="sm"
                          variant="primary"
                          label="在全部任务中搜索"
                          onPress={() => {
                            setFilter(current => ({ ...current, status: "all" }));
                            setMode("all");
                          }}
                        />
                      </View>
                    </FactoryCard>
                  ) : (
                    <View style={{
                      backgroundColor: theme.colors.surface1,
                      borderColor: theme.colors.border,
                      borderWidth: 1,
                      borderRadius: radius.medium,
                      padding: 14,
                      flexDirection: "row",
                      flexWrap: "wrap",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}>
                      <FactoryText theme={theme} tone="muted">当前无待拍板或进行中任务。</FactoryText>
                      <FactoryButton theme={theme} size="sm" variant="primary" icon="Plus" label="新建任务" onPress={openNewTask} />
                    </View>
                  )
                )}
                <ArchiveFooterRow
                  theme={theme}
                  completedCount={counts.completed}
                  canceledCount={counts.canceled}
                  onPress={openArchiveView}
                />
              </>
            )}
          </ScrollView>
        )
      ) : snapshot ? (
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{
            padding: layout.compact ? 12 : 20,
            width: "100%",
            maxWidth: 1120,
            alignSelf: "center",
            gap: 14,
          }}
        >
          {runs.length === 0 ? (
            <WorkbenchEmptyState theme={theme} onCreate={openNewTask} />
          ) : (
            <>
              <FactoryOverviewToolbar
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
                onChangeFilter={patch => {
                  setFilter(current => ({ ...current, ...patch }));
                  if (patch.query !== undefined) syncSelectionForQuery(patch.query);
                }}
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
              />
              {activeFilters && (
                <View style={[factoryStyles.row, { justifyContent: "space-between", paddingHorizontal: 2 }]}>
                  <FactoryText theme={theme} kind="small" tone="muted">
                    显示 {filteredRuns.length} / {counts.total} 项{activeFilterSummary ? ` · ${activeFilterSummary}` : ""}
                  </FactoryText>
                  <FactoryGhostButton theme={theme} label="重置筛选" onPress={resetFilter} />
                </View>
              )}
              {filteredRuns.length === 0 && (
                <FactoryCard theme={theme} compact={layout.compact}>
                  <FactoryText theme={theme} kind="title">没有匹配的流水线记录</FactoryText>
                  <FactoryButton theme={theme} size="sm" label="重置筛选" onPress={resetFilter} />
                </FactoryCard>
              )}
              {groups.map(group => {
                const key = `${filter.groupBy}:${group.key}`;
                return (
                  <FactoryOverviewSection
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
                      ...current,
                      [key]: !(current[key] ?? group.defaultCollapsed),
                    }))}
                    onShowMore={() => setGroupLimits(current => ({
                      ...current,
                      [key]: (current[key] ?? INITIAL_GROUP_LIMIT) + 20,
                    }))}
                    onInspect={focusRun}
                    onReviewOnDesk={focusRun}
                    onToggleSelect={toggleSelect}
                    onDeleteRun={runId => deleteRuns([runId])}
                  />
                );
              })}
            </>
          )}
        </ScrollView>
      ) : null}

      <Modal title="新建任务" open={newTaskOpen} onOpenChange={setNewTaskOpen}>
        <Modal.Content>
          {newTaskOpen && (liveWorkspaces.length === 0 ? (
            <View style={factoryStyles.stack}>
              {startWorkspaceInvalid && (
                <FactoryText theme={theme} kind="small" tone="warning">{startBlockedReason}</FactoryText>
              )}
              <FactoryText theme={theme} tone="muted">
                当前主机暂无活跃工作区，请先在侧边栏创建或打开一个工作区后再新建任务。
              </FactoryText>
            </View>
          ) : (
            <View style={factoryStyles.stack}>
              <View style={{ gap: 6 }}>
                <FactoryText theme={theme} kind="small" tone="muted">目标工作区</FactoryText>
                <View style={factoryStyles.row}>
                  {liveWorkspaces.map(workspace => (
                    <WorkspaceOptionChip
                      key={workspace.id}
                      theme={theme}
                      workspaceId={workspace.id}
                      selected={workspace.id === selectedWorkspace?.id}
                      busy={busyWorkspaceIds.has(workspace.id)}
                      onSelect={() => setStartWorkspaceId(workspace.id)}
                    />
                  ))}
                </View>
              </View>
              {startBlockedReason && (
                <FactoryText theme={theme} kind="small" tone="warning">{startBlockedReason}</FactoryText>
              )}
              {selectedWorkspace && (
                <NewTaskWorkspaceForm
                  key={selectedWorkspace.id}
                  theme={theme}
                  layout={layout}
                  workspaceId={selectedWorkspace.id}
                  snapshot={snapshot}
                  settings={settingsValues}
                  blockedReason={startBlockedReason}
                  onStarted={run => {
                    setNewTaskOpen(false);
                    setFilter(current => (current.query ? { ...current, query: "" } : current));
                    setMode("workbench");
                    setSelectedRunId(run.id);
                  }}
                />
              )}
            </View>
          ))}
        </Modal.Content>
      </Modal>

      <Modal title="软件工厂设置" open={settingsOpen} onOpenChange={setSettingsOpen}>
        <Modal.Content scrollable={false}>
          {settingsOpen && <FactorySettingsScreen {...props} />}
        </Modal.Content>
      </Modal>
    </View>
  );
}
