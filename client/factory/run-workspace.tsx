import { SegmentedControl } from "../ui/primitives";
import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { View } from "react-native";
import {
  FACTORY_ROLE_LABELS, FactorySettingsSchema, factorySettings,
  type FactoryOverviewSnapshot, type FactoryRun,
} from "../../shared/factory";
import { FactoryUrgentActions, type GateDraft } from "./decision-cards";
import { FactoryDeliveryView } from "./delivery-view";
import { summarizeDecisionText } from "./format";
import {
  FACTORY_COPY, formatRunProgressSummary, isActiveRun, needsUserAttention,
  runProgressFraction, runStatusPresentation, runTitle, stageTitle,
} from "./model";
import { cleanProjectLabel } from "./overview-model";
import { FactoryPreviewDecisionCard, FactoryPreviewInlineStrip } from "./preview-card";
import { hasPreviewDecisionContent } from "./preview-model";
import { CommandBar, FactoryRunControls, isInterruptedUrgent, RunElapsed } from "./run-controls";
import { FactoryStageWorkspace } from "./stage-views";
import {
  FactoryButton, FactoryErrorBoundary, FactoryFactRow, FactoryFormattedText,
  FactoryGhostButton, FactoryLink, FactoryProgressBar, factoryStyles,
  FactoryTag, FactoryText, useOpenAgent,
} from "./ui";

export type WorkspaceTab = "overview" | "preview" | "stages" | "delivery";

const WORKSPACE_TABS: readonly (readonly [WorkspaceTab, string])[] = [
  ["overview", "决策与总览"],
  ["preview", "预览与验证"],
  ["stages", "流程与日志"],
  ["delivery", "交付成果"],
];

const defaultSettings = FactorySettingsSchema.parse({});

export function FactoryRunWorkspace({
  props, run, snapshot, readOnly, overview = true, workspaceArchived = false,
  onOpenWorkspace, onStart, onOpenHistory, onReturnBoard,
}: {
  props: PluginSurfaceProps;
  run: FactoryRun;
  snapshot: FactoryOverviewSnapshot;
  readOnly: boolean;
  overview?: boolean;
  workspaceArchived?: boolean;
  onOpenWorkspace?: () => void;
  onStart?: () => void;
  onOpenHistory?: () => void;
  onReturnBoard?: () => void;
}) {
  const { theme, layout, navigation, host } = props;
  const settings = useSettings(factorySettings);
  const settingsValues = settings.status === "ready" ? settings.values : defaultSettings;
  const [tabState, setTabState] = useState<{ runId: string; tab: WorkspaceTab }>({ runId: run.id, tab: "overview" });
  const [menuState, setMenuState] = useState<{ runId: string; open: boolean }>({ runId: run.id, open: false });
  const [gateDrafts, setGateDrafts] = useState<Record<string, GateDraft>>({});
  const tab: WorkspaceTab = tabState.runId === run.id ? tabState.tab : "overview";
  const moreOpen = menuState.runId === run.id ? menuState.open : false;
  const gateDraftKey = run.pendingGate ? `${run.id}:${run.pendingGate.id}` : null;
  const gateDraft = gateDraftKey ? gateDrafts[gateDraftKey] : undefined;
  const setTab = (next: WorkspaceTab) => setTabState({ runId: run.id, tab: next });
  const toggleMore = () => setMenuState({ runId: run.id, open: !moreOpen });

  const openAgent = useOpenAgent(run.workspaceId, navigation, host.id, overview, workspaceArchived);
  const active = isActiveRun(run);
  const attention = needsUserAttention(run);
  const hasUrgent = Boolean(run.pendingPermission || run.pendingGate || isInterruptedUrgent(run));
  const [label, tone] = runStatusPresentation(run);
  const progress = runProgressFraction(run);
  const headingTitle = run.title.trim() || runTitle(run);
  const projectLabel = cleanProjectLabel(run);
  const agentId = run.pendingPermission?.agentId ?? run.activeAgentId ??
    run.stages.find(stage => stage.id === run.currentStageId)?.agentId ?? run.roleAgents[run.currentRole]?.agentId;
  const showAgentAction = Boolean(active && !workspaceArchived && agentId && (!overview || navigation));
  const rawResult = !active
    ? (run.deliveryReport || run.history.at(-1)?.detail || null)
    : (run.stages.find(stage => stage.id === run.currentStageId)?.summary || null);
  const resultSummary = rawResult ? summarizeDecisionText(rawResult, 180).brief : "";
  const headerFacts = [
    ...(projectLabel ? [{ label: projectLabel }] : []),
    { label: stageTitle(run, run.currentStageId) },
    { label: FACTORY_ROLE_LABELS[run.currentRole] },
    ...(run.reworkCount > 0 ? [{
      label: run.status === "completed" ? `历史返工 ${run.reworkCount} 轮` : `返工 ${run.reworkCount}/${run.maxAutoRework}`,
      tone: (run.status === "completed" || run.status === "canceled" ? "muted" : "warning") as "muted" | "warning",
    }] : []),
  ];
  const hasPreviewTabContent = hasPreviewDecisionContent(run, settingsValues.previewEnabled);

  return (
    <View style={factoryStyles.stack}>
      <View style={{
        gap: 8,
        paddingBottom: 12,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      }}>
        <View style={[factoryStyles.row, { justifyContent: "space-between", alignItems: "flex-start" }]}>
          <View style={{ flex: 1, minWidth: 180, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            <FactoryText theme={theme} kind="heading" lines={2}>{headingTitle}</FactoryText>
            <FactoryTag theme={theme} label={label} tone={tone} />
            {workspaceArchived && !attention && (
              <FactoryTag theme={theme} label="工作区已归档" icon="Archive" tone="muted" />
            )}
          </View>
          <View style={[factoryStyles.row, { gap: 4 }]}>
            {onReturnBoard && (
              <FactoryGhostButton theme={theme} icon="ArrowLeft" label="返回看板" onPress={onReturnBoard} />
            )}
            {onOpenWorkspace && !workspaceArchived && (
              <FactoryGhostButton theme={theme} icon="FolderOpen" label={FACTORY_COPY.openWorkspace} onPress={onOpenWorkspace} />
            )}
            {onStart && (
              <FactoryButton theme={theme} size="sm" variant="primary" icon="Plus" label="新建" onPress={onStart} />
            )}
            {onOpenHistory && (
              <FactoryGhostButton theme={theme} icon="History" label="历史" onPress={onOpenHistory} />
            )}
            <FactoryGhostButton
              theme={theme}
              icon="MoreHorizontal"
              label=""
              accessibilityLabel="更多操作与原始需求"
              active={moreOpen}
              onPress={toggleMore}
            />
          </View>
        </View>

        <View style={[factoryStyles.row, { justifyContent: "space-between" }]}>
          <FactoryFactRow theme={theme} items={headerFacts} />
          <RunElapsed theme={theme} run={run} />
        </View>

        <FactoryProgressBar theme={theme} ratio={progress.ratio} tone={tone} height={4} />

        {moreOpen && (
          <View style={{
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.border,
            borderWidth: 1,
            borderRadius: 10,
            padding: 12,
            gap: 10,
            marginTop: 4,
          }}>
            <FactoryText theme={theme} kind="small" tone="muted">
              创建于 {new Date(run.createdAt).toLocaleString()} · 更新于 {new Date(run.updatedAt).toLocaleString()}
              {run.completedAt ? ` · 结束于 ${new Date(run.completedAt).toLocaleString()}` : ""}
            </FactoryText>
            {(run.prUrl || run.reviewUrl || run.issueNumber !== null) && (
              <View style={factoryStyles.row}>
                {run.prUrl && <FactoryLink theme={theme} label="打开 PR" url={run.prUrl} />}
                {run.reviewUrl && <FactoryLink theme={theme} label="打开评审" url={run.reviewUrl} />}
                {run.issueNumber !== null && (run.issueUrl
                  ? <FactoryLink theme={theme} label={`Issue #${run.issueNumber}`} url={run.issueUrl} />
                  : <FactoryTag theme={theme} label={`Issue #${run.issueNumber}`} icon="FileText" tone="info" />)}
              </View>
            )}
            {hasUrgent && !isInterruptedUrgent(run) && (
              <FactoryRunControls theme={theme} run={run} readOnly={readOnly} workspaceArchived={workspaceArchived} />
            )}
            <View style={{ gap: 6 }}>
              <FactoryText theme={theme} kind="small" tone="muted">原始需求</FactoryText>
              <FactoryFormattedText theme={theme} text={run.requirement} kind="small" boxed />
            </View>
          </View>
        )}
      </View>

      <View style={factoryStyles.row}>
        <SegmentedControl
          theme={theme}
          options={WORKSPACE_TABS}
          value={tab}
          onChange={setTab}
        />
      </View>

      {tab === "overview" && (
        <View style={factoryStyles.stack}>
          {hasUrgent ? (
            <FactoryErrorBoundary theme={theme} key={run.id + ":urgent"} label="待处理任务">
              <FactoryUrgentActions
                props={props}
                run={run}
                readOnly={readOnly}
                overview={overview}
                workspaceArchived={workspaceArchived}
                onOpenPreviewTab={() => setTab("preview")}
                gateDraft={gateDraft}
                onChangeGateDraft={next => {
                  if (!gateDraftKey) return;
                  setGateDrafts(current => ({ ...current, [gateDraftKey]: next }));
                }}
                onClearGateDraft={() => {
                  if (!gateDraftKey) return;
                  setGateDrafts(current => {
                    if (!(gateDraftKey in current)) return current;
                    const next = { ...current };
                    delete next[gateDraftKey];
                    return next;
                  });
                }}
              />
            </FactoryErrorBoundary>
          ) : (
            <View style={{
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
              borderWidth: 1,
              borderRadius: 10,
              padding: layout.compact ? 12 : 14,
              gap: 10,
            }}>
              <FactoryText theme={theme} kind="title">{formatRunProgressSummary(run)}</FactoryText>
              {resultSummary ? <FactoryText theme={theme} selectable lines={3}>{resultSummary}</FactoryText> : null}
              <FactoryPreviewInlineStrip
                theme={theme}
                run={run}
                onOpenPreviewTab={() => setTab("preview")}
              />
              {(showAgentAction || run.prUrl || run.reviewUrl || run.issueNumber !== null) && (
                <View style={factoryStyles.row}>
                  {showAgentAction && agentId && (
                    <FactoryGhostButton
                      theme={theme}
                      icon="MessageSquare"
                      label="当前岗位对话"
                      onPress={() => openAgent(agentId)}
                    />
                  )}
                  {run.prUrl && <FactoryLink theme={theme} label="打开 PR" url={run.prUrl} />}
                  {run.reviewUrl && <FactoryLink theme={theme} label="打开评审" url={run.reviewUrl} />}
                  {run.issueNumber !== null && (run.issueUrl
                    ? <FactoryLink theme={theme} label={`Issue #${run.issueNumber}`} url={run.issueUrl} />
                    : <FactoryTag theme={theme} label={`Issue #${run.issueNumber}`} icon="FileText" tone="info" />)}
                </View>
              )}
              <FactoryRunControls theme={theme} run={run} readOnly={readOnly} workspaceArchived={workspaceArchived} />
            </View>
          )}

          {!readOnly && !workspaceArchived && active && !run.stopIntent && (
            <CommandBar key={run.id} theme={theme} run={run} />
          )}
        </View>
      )}

      {tab === "preview" && (
        <FactoryErrorBoundary theme={theme} key={run.id + ":preview"} label="预览与验证">
          {hasPreviewTabContent ? (
            <FactoryPreviewDecisionCard
              theme={theme}
              compact={layout.compact}
              run={run}
              readOnly={readOnly}
              workspaceArchived={workspaceArchived}
            />
          ) : (
            <View style={{
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
              borderWidth: 1,
              borderRadius: 10,
              padding: 14,
            }}>
              <FactoryText theme={theme} tone="muted">
                {settingsValues.previewEnabled
                  ? "当前任务暂无预览或验证记录。"
                  : "当前任务暂无预览或验证记录，可在工厂设置中开启预览环境。"}
              </FactoryText>
            </View>
          )}
        </FactoryErrorBoundary>
      )}

      {tab === "stages" && (
        <FactoryErrorBoundary theme={theme} key={run.id + ":stages"} label="流程与日志">
          <FactoryStageWorkspace
            props={props}
            run={run}
            snapshot={snapshot}
            readOnly={readOnly}
            overview={overview}
            workspaceArchived={workspaceArchived}
          />
        </FactoryErrorBoundary>
      )}

      {tab === "delivery" && (
        <FactoryErrorBoundary theme={theme} key={run.id + ":delivery"} label="交付成果">
          <FactoryDeliveryView theme={theme} run={run} />
        </FactoryErrorBoundary>
      )}
    </View>
  );
}
