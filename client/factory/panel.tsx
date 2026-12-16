import {
  useHosts, useSettings, useWorkspace, useWorkspaceLayout, useWorkspaces,
  type PluginSurfaceProps, type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, View } from "react-native";
import {
  FactorySettingsSchema, appointedProfile, effectiveAppointment, factorySettings,
  type FactoryOverviewSnapshot, type FactoryRun,
} from "../../shared/factory";
import { summarizeDecisionText } from "./format";
import {
  formatDetailSubtitle, formatRunProgressSummary, isActiveRun, isRunWorkspaceArchived,
  partitionProjectRuns, pickWorkspaceRun, runProgressFraction, runStatusPresentation, runTitle,
} from "./model";
import { FactoryRunControls, isInterruptedUrgent, RunElapsed } from "./run-controls";
import { FactoryRunWorkspace } from "./run-workspace";
import { FactoryStartForm } from "./start-form";
import { factoryPanelRunId, useFactoryFeed } from "./store";
import {
  FactoryButton, FactoryCard, FactoryLink, FactoryNotices, FactoryProgressBar,
  factoryReadOnly, factoryStyles, FactoryTag, FactoryText, useOpenAgent, type FactoryTheme,
} from "./ui";

export { CommandBar } from "./run-controls";
export { FactoryGateCard, FactoryPermissionCard, FactoryUrgentActions } from "./decision-cards";
export { FactoryRunTimeline, FactoryStageDetail } from "./stage-views";

const defaultSettings = FactorySettingsSchema.parse({});
const isLiveWorkspace = (item: { readonly archivingAt: string | null }) => !item.archivingAt;

export function FactoryRunSummary({
  props, run, readOnly, onStart, overview = false, workspaceArchived = false, showArchivedTag = true,
}: {
  props: PluginSurfaceProps;
  run: FactoryRun;
  readOnly: boolean;
  onStart?: () => void;
  overview?: boolean;
  workspaceArchived?: boolean;
  showArchivedTag?: boolean;
}) {
  const { theme, layout } = props;
  const [label, tone] = runStatusPresentation(run);
  const progress = runProgressFraction(run);
  const rawResult = !isActiveRun(run) ? (run.deliveryReport || run.history.at(-1)?.detail || null) : null;
  const resultSummary = rawResult ? summarizeDecisionText(rawResult, 160).brief : "";
  const location = formatDetailSubtitle(run);
  return (
    <FactoryCard theme={theme} compact={layout.compact}>
      <View style={factoryStyles.row}>
        <FactoryTag theme={theme} label={label} tone={tone} />
        {workspaceArchived && showArchivedTag && <FactoryTag theme={theme} label="工作区已归档" icon="Archive" tone="muted" />}
        <FactoryText theme={theme} kind="title">{run.title.trim() || runTitle(run)}</FactoryText>
      </View>
      {(overview || workspaceArchived) && location ? <FactoryText theme={theme} kind="small" tone="muted">{location}</FactoryText> : null}
      <FactoryProgressBar theme={theme} ratio={progress.ratio} tone={tone} height={4} />
      <View style={factoryStyles.row}>
        <FactoryText theme={theme} kind="small">{formatRunProgressSummary(run)}</FactoryText>
        <RunElapsed theme={theme} run={run} />
      </View>
      {resultSummary ? <FactoryText theme={theme} selectable lines={2}>{resultSummary}</FactoryText> : null}
      {(onStart || run.prUrl || run.reviewUrl) && (
        <View style={factoryStyles.row}>
          {onStart && <FactoryButton theme={theme} size="sm" label="新建任务" variant="primary" icon="Plus" onPress={onStart} />}
          {run.prUrl && <FactoryLink theme={theme} label="打开 PR" url={run.prUrl} />}
          {run.reviewUrl && <FactoryLink theme={theme} label="打开评审" url={run.reviewUrl} />}
        </View>
      )}
      {!isInterruptedUrgent(run) && <FactoryRunControls theme={theme} run={run} readOnly={readOnly} workspaceArchived={workspaceArchived} />}
    </FactoryCard>
  );
}

export function FactoryRunRecordDetail({
  props, run, snapshot, readOnly, overview = true, workspaceArchived = false,
}: {
  props: PluginSurfaceProps;
  run: FactoryRun;
  snapshot: FactoryOverviewSnapshot;
  readOnly: boolean;
  overview?: boolean;
  workspaceArchived?: boolean;
}) {
  return <FactoryRunWorkspace props={props} run={run} snapshot={snapshot} readOnly={readOnly} overview={overview} workspaceArchived={workspaceArchived} />;
}

function HistoryList({ theme, title, runs, activeWorkspaceIds, hostOnline, showWorkspace, onSelect }: {
  theme: FactoryTheme;
  title: string;
  runs: FactoryRun[];
  activeWorkspaceIds: ReadonlySet<string>;
  hostOnline: boolean;
  showWorkspace: boolean;
  onSelect(run: FactoryRun): void;
}) {
  if (!runs.length) return null;
  return (
    <FactoryCard theme={theme} compact>
      <View style={factoryStyles.row}>
        <FactoryText theme={theme} kind="title">{title}</FactoryText>
        <FactoryTag theme={theme} label={String(runs.length)} tone="muted" />
      </View>
      {runs.map(run => {
        const [label, tone] = runStatusPresentation(run);
        const archived = isRunWorkspaceArchived(run.workspaceId, activeWorkspaceIds, hostOnline);
        const subtitle = showWorkspace ? formatDetailSubtitle(run) : "";
        return (
          <Pressable accessibilityRole="button" key={run.id} onPress={() => onSelect(run)} style={({ pressed }) => ({
            paddingVertical: 8, borderBottomWidth: 1, borderColor: theme.colors.border,
            backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1, gap: 4,
          })}>
            <FactoryText theme={theme} lines={1}>{run.title.trim() || runTitle(run)}</FactoryText>
            <View style={factoryStyles.row}>
              <FactoryTag theme={theme} label={label} tone={tone} />
              {archived && <FactoryTag theme={theme} label="工作区已归档" icon="Archive" tone="muted" />}
              {subtitle ? <FactoryText theme={theme} kind="small" tone="muted" lines={1}>{subtitle}</FactoryText> : null}
              <FactoryText theme={theme} kind="small" tone="muted">{new Date(run.createdAt).toLocaleString()}</FactoryText>
            </View>
          </Pressable>
        );
      })}
    </FactoryCard>
  );
}

function RunHistory({ theme, workspaceRuns, projectRuns, activeWorkspaceIds, hostOnline, onSelect }: {
  theme: FactoryTheme;
  workspaceRuns: FactoryRun[];
  projectRuns: FactoryRun[];
  activeWorkspaceIds: ReadonlySet<string>;
  hostOnline: boolean;
  onSelect(run: FactoryRun): void;
}) {
  if (!workspaceRuns.length && !projectRuns.length) {
    return <FactoryCard theme={theme} compact><FactoryText theme={theme} tone="muted">暂无历史记录。</FactoryText></FactoryCard>;
  }
  return (
    <View style={factoryStyles.stack}>
      <HistoryList theme={theme} title="本工作区历史" runs={workspaceRuns} activeWorkspaceIds={activeWorkspaceIds}
        hostOnline={hostOnline} showWorkspace={false} onSelect={onSelect} />
      <HistoryList theme={theme} title="同项目其他工作区（含已归档）" runs={projectRuns} activeWorkspaceIds={activeWorkspaceIds}
        hostOnline={hostOnline} showWorkspace onSelect={onSelect} />
    </View>
  );
}

export function FactoryWorkspacePanel(props: PluginWorkspacePanelProps) {
  const workspaceLayout = useWorkspaceLayout(props.workspaceId);
  const target = factoryPanelRunId(workspaceLayout, props.tab.id);
  return <FactoryPanelContent key={props.workspaceId + ":" + (target ? target + ":" + props.revision : "current")} {...props} target={target} />;
}

function FactoryPanelContent(props: PluginWorkspacePanelProps & { target: string | null }) {
  const { workspaceId, theme, layout, target, host } = props;
  const feed = useFactoryFeed();
  const { snapshot } = feed;
  const hosts = useHosts();
  const hostOnline = hosts.some(item => item.serverId === host.id && item.status === "online") || feed.connectionState === "connected";
  const workspaceQuery = useMemo(() => ({ hosts: [host.id], where: isLiveWorkspace }), [host.id]);
  const liveWorkspaces = useWorkspaces(workspaceQuery);
  const activeWorkspaceIds = useMemo(() => new Set(liveWorkspaces.map(item => item.id)), [liveWorkspaces]);
  const projectId = useWorkspace(workspaceId, item => item.projectId);
  const currentProjectName = useWorkspace(workspaceId, item => item.projectDisplayName);
  const openAgent = useOpenAgent(workspaceId, props.navigation, host.id);
  const settings = useSettings(factorySettings);
  const [creating, setCreating] = useState(false);
  const [viewingHistory, setViewingHistory] = useState(false);
  const [historyId, setHistoryId] = useState(target);
  const { workspaceRuns, projectRuns } = partitionProjectRuns(snapshot?.runs ?? [], workspaceId, [currentProjectName]);
  const tester = effectiveAppointment(snapshot?.appointments ?? [], "tester", { id: "", projectId: projectId ?? undefined });
  const current = pickWorkspaceRun(workspaceRuns, workspaceId);
  const visible = historyId ? workspaceRuns.find(run => run.id === historyId) ?? projectRuns.find(run => run.id === historyId) : current;
  const hasActive = Boolean(current && isActiveRun(current));
  const foreignWorkspace = Boolean(visible && visible.workspaceId !== workspaceId);
  const visibleArchived = Boolean(visible && isRunWorkspaceArchived(visible.workspaceId, activeWorkspaceIds, hostOnline));
  const workers = snapshot?.unfinishedWorkers.filter(item => item.workspaceId === workspaceId) ?? [];
  const readOnly = factoryReadOnly(feed);
  const reason = hasActive ? "当前流水线结束后可新建任务" : workers.length ? "旧岗位结束后可新建任务" :
    readOnly ? "只读期间无法启动任务" : snapshot?.appointmentWarning ?? null;
  const form = !hasActive && !viewingHistory && (creating || (!current && !historyId));
  const otherActive = hasActive && current !== visible ? current : null;
  const totalHistory = workspaceRuns.length + projectRuns.length;
  const panelReadOnly = readOnly || Boolean(otherActive) || foreignWorkspace;
  const canReturnBoard = Boolean(historyId && !otherActive && !foreignWorkspace);
  const foreignSubtitle = foreignWorkspace && visible ? formatDetailSubtitle(visible) : "";

  function showBoard(id: string | null = null) {
    setCreating(false);
    setViewingHistory(false);
    setHistoryId(id);
  }

  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ gap: 12, padding: layout.compact ? 12 : 20, maxWidth: 1100, width: "100%", alignSelf: "center" }}>
      <FactoryNotices theme={theme} feed={feed} />
      {workers.map(worker => (
        <FactoryCard theme={theme} compact tone="warning" key={worker.agentId}>
          <FactoryTag theme={theme} icon="AlertTriangle" label="旧岗位尚未确认结束" tone="warning" />
          <FactoryText theme={theme} lines={1}>{workspaceRuns.find(item => item.id === worker.runId)?.title ?? worker.agentId}</FactoryText>
          <FactoryButton theme={theme} label="打开旧会话" onPress={() => openAgent(worker.agentId)} />
        </FactoryCard>
      ))}
      {snapshot && <>
        {otherActive && !viewingHistory && (
          <FactoryCard theme={theme} compact tone={runStatusPresentation(otherActive)[1]}>
            <FactoryTag theme={theme} icon="Factory" label={"当前任务 · " + runStatusPresentation(otherActive)[0]} tone={runStatusPresentation(otherActive)[1]} />
            <FactoryButton theme={theme} label={"返回当前任务 · " + runTitle(otherActive)} onPress={() => showBoard()} />
          </FactoryCard>
        )}
        {foreignWorkspace && visible && !form && !viewingHistory && (
          <FactoryCard theme={theme} compact tone="info">
            <View style={factoryStyles.row}><FactoryTag theme={theme} icon="Folder" label="同项目其他工作区记录" tone="info" /></View>
            {foreignSubtitle ? <FactoryText theme={theme} kind="small" tone="muted">{foreignSubtitle}</FactoryText> : null}
            <View style={factoryStyles.row}>
              <FactoryButton theme={theme} label={current ? "返回本工作区看板" : "返回新建任务"} onPress={() => showBoard()} />
              <FactoryButton theme={theme} icon="ExternalLink" label="在总览中打开" onPress={() => { feed.openOverview(visible.id); }} />
            </View>
          </FactoryCard>
        )}
        {viewingHistory ? (
          <View style={factoryStyles.stack}>
            <View style={factoryStyles.row}>
              <View style={{ flexGrow: 1 }}><FactoryText theme={theme} kind="title">历史记录</FactoryText></View>
              <FactoryButton theme={theme} size="sm" icon="ArrowLeft" label="返回看板" onPress={() => setViewingHistory(false)} />
            </View>
            <RunHistory theme={theme} workspaceRuns={workspaceRuns} projectRuns={projectRuns}
              activeWorkspaceIds={activeWorkspaceIds} hostOnline={hostOnline} onSelect={run => showBoard(run.id)} />
          </View>
        ) : form || !visible ? (
          <View style={factoryStyles.stack}>
            <View style={factoryStyles.row}>
              <View style={{ flexGrow: 1 }}><FactoryText theme={theme} kind="title">软件工厂</FactoryText></View>
              {((historyId && !otherActive && !foreignWorkspace) || (form && current)) && (
                <FactoryButton theme={theme} size="sm" label="返回看板" onPress={() => showBoard()} />
              )}
              {form && totalHistory > 0 && (
                <FactoryButton theme={theme} size="sm" label={`历史记录（${totalHistory}）`} onPress={() => setViewingHistory(true)} />
              )}
              {!form && !visible && (
                <FactoryButton theme={theme} size="sm" label="新建任务" icon="Plus" disabled={Boolean(reason)} onPress={() => setCreating(true)} />
              )}
              {reason && <FactoryText theme={theme} kind="small" tone="muted">{reason}</FactoryText>}
            </View>
            {form ? (
              <FactoryStartForm theme={theme} layout={layout} workspaceId={workspaceId}
                tester={tester ? appointedProfile(tester, snapshot.profiles) ?? undefined : snapshot.profiles.find(profile => profile.id === snapshot.roleBindings.tester)}
                settings={settings.status === "ready" ? settings.values : defaultSettings} blocked={Boolean(reason)} onStarted={() => showBoard()} />
            ) : <FactoryText theme={theme} tone="warning">该任务已不在当前快照中，请返回看板。</FactoryText>}
          </View>
        ) : (
          <FactoryRunWorkspace key={visible.id} props={props} run={visible} snapshot={snapshot}
            readOnly={panelReadOnly} overview={foreignWorkspace} workspaceArchived={visibleArchived}
            onStart={reason ? undefined : () => setCreating(true)}
            onOpenHistory={totalHistory > 0 ? () => setViewingHistory(true) : undefined}
            onReturnBoard={canReturnBoard ? () => showBoard() : undefined} />
        )}
      </>}
    </ScrollView>
  );
}
