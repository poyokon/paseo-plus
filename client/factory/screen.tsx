import {
  useHosts, useRpc, useWorkspaceLayout, useWorkspaces,
  type PluginScreenProps, type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { ScrollView, SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { factoryDeleteRunsRpc, FACTORY_SCREEN_ID, type FactoryOverviewSnapshot, type FactoryRun } from "../../shared/factory";
import {
  FactoryButton, FactoryCard, FactoryNotices,
  factoryReadOnly, factoryStyles, FactoryTag, FactoryText,
} from "./ui";
import { isRunWorkspaceArchived, needsUserAttention } from "./model";
import {
  DEFAULT_OVERVIEW_FILTER, deletableRunIds, filterAndSortOverviewRuns, groupOverviewRuns,
  summarizeOverviewCounts, toggleSelectedRunId, type OverviewFilterState,
} from "./overview-model";
import { FactoryOverviewSection } from "./overview-row";
import { FactoryOverviewToolbar } from "./overview-toolbar";
import { FactoryRunRecordDetail } from "./panel";
import { openFactoryPanel, useFactoryFeed, useFactorySnapshot } from "./store";

const INITIAL_GROUP_LIMIT = 10;
const isLiveWorkspace = (item: { readonly archivingAt: string | null }) => !item.archivingAt;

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
  props, run, snapshot, readOnly, workspaceArchived, onBack,
}: {
  props: PluginScreenProps;
  run: FactoryRun;
  snapshot: FactoryOverviewSnapshot;
  readOnly: boolean;
  workspaceArchived: boolean;
  onBack(): void;
}) {
  const { theme, host, navigation } = props;
  const openWorkspace = useOpenWorkspaceBoard(run, host.id, navigation);
  return (
    <View style={factoryStyles.stack}>
      <View style={factoryStyles.row}>
        <FactoryButton theme={theme} icon="ArrowLeft" label="返回总览" onPress={onBack} />
        {!workspaceArchived && <FactoryButton theme={theme} icon="FolderOpen" label="打开工作区看板" onPress={openWorkspace} />}
        {workspaceArchived && <FactoryTag theme={theme} icon="Archive" label="工作区已归档 · 只读记录视图" tone="muted" />}
      </View>
      <FactoryRunRecordDetail props={props} run={run} snapshot={snapshot} readOnly={readOnly} overview workspaceArchived={workspaceArchived} />
    </View>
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
  const filteredRuns = filterAndSortOverviewRuns(runs, filter, activeWorkspaceIds, hostOnline);
  const groups = groupOverviewRuns(filteredRuns, filter.groupBy);
  const deletableIds = new Set(deletableRunIds(filteredRuns));
  const selectedIds = new Set(selectedRunIds.filter(id => deletableIds.has(id)));
  if (selectedIds.size !== selectedRunIds.length) setSelectedRunIds([...selectedIds]);

  function openRun(runId: string | null) {
    setSelectedRunId(runId);
    feed.openOverview(runId ?? undefined);
  }

  function resetFilter() {
    setFilter(DEFAULT_OVERVIEW_FILTER);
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
      toast.show(`已清理 ${deleted.size} 条历史记录${skipped ? `，跳过 ${skipped} 条` : ""}`, {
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
      padding: layout.compact ? 12 : 20, width: "100%", maxWidth: 1280, alignSelf: "center", gap: 20,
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
            onBack={() => openRun(null)}
          />
        ) : (
          <FactoryCard theme={theme} compact={layout.compact} tone="warning">
            <FactoryText theme={theme} tone="warning">未找到对应的流水线记录（可能已被历史保留上限清理）。</FactoryText>
            <FactoryButton theme={theme} icon="ArrowLeft" label="返回总览" onPress={() => openRun(null)} />
          </FactoryCard>
        )
      ) : (
        <>
          {snapshot && runs.length === 0 && <FactoryText theme={theme} tone="muted">
            暂无流水线。在工作区中打开「软件工厂」开始任务。
          </FactoryText>}
          {runs.length > 0 && <FactoryOverviewToolbar
            theme={theme}
            layout={layout}
            counts={counts}
            filter={filter}
            filteredCount={filteredRuns.length}
            deletableFilteredCount={deletableIds.size}
            managing={managing}
            selectedCount={selectedIds.size}
            deleting={deleting}
            readOnly={readOnly}
            onChangeFilter={patch => setFilter(current => ({ ...current, ...patch }))}
            onResetFilter={resetFilter}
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
              onToggleCollapse={() => setCollapsedOverrides(current => ({
                ...current, [key]: !(current[key] ?? group.defaultCollapsed),
              }))}
              onShowMore={() => setGroupLimits(current => ({
                ...current, [key]: (current[key] ?? INITIAL_GROUP_LIMIT) + 20,
              }))}
              onInspect={run => openRun(run.id)}
              onToggleSelect={toggleSelect}
              onDeleteRun={runId => deleteRuns([runId])}
            />;
          })}
        </>
      )}
    </ScrollView>
  );
}
