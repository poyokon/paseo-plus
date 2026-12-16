import { SegmentedControl } from "../ui/primitives";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, View } from "react-native";
import {
  FACTORY_ROLE_LABELS, FACTORY_STAGE_META,
  type FactoryOverviewSnapshot, type FactoryRun, type FactoryStageId,
} from "../../shared/factory";
import { FactoryFlowchart } from "./flowchart";
import {
  buildFlowView, formatStageElapsedLabel, historyEventLabel,
  stageStatusPresentation, stageTitle,
} from "./model";
import { FactoryRoster } from "./roster";
import { FactoryLines, type Surface } from "./run-controls";
import { useFactoryClock } from "./store";
import {
  FactoryErrorBoundary, FactoryFormattedText, FactoryGhostButton, FactoryLink,
  factoryStyles, FactoryTag, FactoryText, StatusDot, toneColor, type FactoryTheme,
} from "./ui";

type StageSubView = "pipeline" | "roster" | "timeline";

const STAGE_SUB_VIEWS: readonly (readonly [StageSubView, string])[] = [
  ["pipeline", "流程与阶段"],
  ["roster", "团队岗位"],
  ["timeline", "完整时间线"],
];

function StageElapsed({ theme, run, id }: { theme: FactoryTheme; run: FactoryRun; id: FactoryStageId }) {
  const stage = run.stages.find(item => item.id === id);
  const meta = FACTORY_STAGE_META[id];
  const running = !meta.isTerminal && run.status === "running" && run.currentStageId === id && !stage?.finishedAt;
  const waitingGate = run.currentStageId === id &&
    (run.status === "waiting_gate" ||
      (Boolean(meta.isGate) && run.status !== "completed" && run.status !== "canceled" && !stage?.finishedAt));
  const live = running || waitingGate;
  const now = useFactoryClock(live);
  const label = formatStageElapsedLabel(run, id, live ? now : Date.parse(run.updatedAt));
  if (!label) return null;
  return <FactoryText theme={theme} kind="small" tone="muted">{label}</FactoryText>;
}

export function FactoryStageDetail({ theme, layout, run, selected }: Surface & { run: FactoryRun; selected: FactoryStageId }) {
  const stage = run.stages.find(item => item.id === selected);
  const history = run.history.filter(entry => entry.stageId === selected).slice().reverse();
  const prUrl = stage?.artifacts.prUrl ?? (selected === "deliver" || selected === "review" ? run.prUrl : null);
  const reviewUrl = stage?.artifacts.reviewUrl ?? (selected === "review" ? run.reviewUrl : null);
  const repoUrl = (stage?.artifacts.prUrl ?? run.prUrl)?.match(/^(https?:\/\/[^/]+\/[^/]+\/[^/]+)\/pulls?\/\d+/i)?.[1];
  const commit = stage?.artifacts.commitSha;
  const commitUrl = repoUrl && commit && /^[\da-f]{7,64}$/i.test(commit) ? `${repoUrl}/commit/${commit}` : null;
  return (
    <View style={{
      backgroundColor: theme.colors.surface1,
      borderColor: theme.colors.border,
      borderWidth: 1,
      borderRadius: 10,
      padding: layout.compact ? 12 : 14,
      gap: 10,
    }}>
      <View style={factoryStyles.row}>
        <FactoryText theme={theme} kind="title">{stageTitle(run, selected)}</FactoryText>
        {stage && (
          <FactoryTag
            theme={theme}
            label={stageStatusPresentation(run, selected)[0]}
            tone={stageStatusPresentation(run, selected)[1]}
          />
        )}
        {stage && stage.attempt > 0 && (
          <FactoryText theme={theme} kind="small" tone="muted">第 {stage.attempt} 次执行</FactoryText>
        )}
      </View>
      <StageElapsed theme={theme} run={run} id={selected} />
      {selected === "intake" && <FactoryLines theme={theme} label="验收标准" values={run.acceptanceCriteria} />}
      {selected === "design" && run.designNotes && <FactoryFormattedText theme={theme} text={run.designNotes} boxed />}
      {selected === "deliver" && run.deliveryReport && <FactoryFormattedText theme={theme} text={run.deliveryReport} boxed />}
      {stage?.summary && stage.summary !== (selected === "design" ? run.designNotes : selected === "deliver" ? run.deliveryReport : null) && (
        <FactoryFormattedText theme={theme} text={stage.summary} />
      )}
      {stage?.error && <FactoryFormattedText theme={theme} text={stage.error} tone="danger" />}
      <FactoryLines theme={theme} label="检查发现" values={stage?.findings ?? []} />
      <FactoryLines theme={theme} label="产物文件" values={stage?.artifacts.changedFiles ?? []} />
      <FactoryLines theme={theme} label="验证命令" values={stage?.artifacts.verificationCommands ?? []} />
      {selected === "test" && stage && (stage.status === "passed" || stage.status === "rework" || stage.status === "failed") &&
        !stage.artifacts.verificationCommands.some(command => command.trim()) && (
          <FactoryTag theme={theme} tone="warning" icon="AlertTriangle" label="未附验证命令证据" />
        )}
      <View style={factoryStyles.row}>
        {commitUrl && commit ? <FactoryLink theme={theme} label={`提交 ${commit.slice(0, 7)}`} url={commitUrl} /> :
          commit && <FactoryText theme={theme} kind="small" selectable>提交 · {commit}</FactoryText>}
        {prUrl && <FactoryLink theme={theme} label="打开 PR" url={prUrl} />}
        {reviewUrl && <FactoryLink theme={theme} label="打开评审" url={reviewUrl} />}
        {stage?.artifacts.previewUrl && <FactoryLink theme={theme} label="打开开发预览" url={stage.artifacts.previewUrl} />}
        {stage?.artifacts.reportUrl && <FactoryLink theme={theme} label="测试报告 / 回放" url={stage.artifacts.reportUrl} />}
        {stage?.artifacts.videoUrl && <FactoryLink theme={theme} label="验证录屏" url={stage.artifacts.videoUrl} />}
      </View>
      {history.length > 0 ? (
        <View style={factoryStyles.stack}>
          <FactoryText theme={theme} kind="small" tone="muted">本阶段记录</FactoryText>
          {history.map(entry => (
            <View key={entry.id} style={{ borderLeftWidth: 2, borderLeftColor: theme.colors.border, paddingLeft: 10, gap: 4 }}>
              <FactoryText theme={theme} kind="small" tone="muted">
                {new Date(entry.at).toLocaleString()} · {FACTORY_ROLE_LABELS[entry.role]}
              </FactoryText>
              <FactoryFormattedText theme={theme} text={entry.detail} />
            </View>
          ))}
        </View>
      ) : (
        <FactoryText theme={theme} kind="small" tone="muted">此阶段暂无执行记录。</FactoryText>
      )}
    </View>
  );
}

export function FactoryRunTimeline({ theme, layout, run }: Surface & { run: FactoryRun }) {
  const entries = run.history.slice().reverse();
  return (
    <View style={{
      backgroundColor: theme.colors.surface1,
      borderColor: theme.colors.border,
      borderWidth: 1,
      borderRadius: 10,
      padding: layout.compact ? 12 : 14,
      gap: 10,
    }}>
      <View style={factoryStyles.row}>
        <FactoryText theme={theme} kind="title">完整时间线</FactoryText>
        <FactoryTag theme={theme} label={String(entries.length)} tone="muted" />
      </View>
      {entries.length > 0 ? entries.map(entry => {
        const tone = entry.event === "failed" || entry.event === "canceled" || entry.event === "workspace_archive_failed" ? "danger"
          : ["rework", "changes_requested", "blocked", "waiting_gate", "escalate", "permission_requested", "workspace_archive_skipped"].includes(entry.event) ? "warning"
          : ["completed", "manual_complete", "pass", "approved", "ready", "proceed", "workspace_archived"].includes(entry.event) ? "success" : "muted";
        return (
          <View key={entry.id} style={{ borderLeftWidth: 2, borderLeftColor: theme.colors.border, paddingLeft: 10, gap: 4 }}>
            <View style={factoryStyles.row}>
              <FactoryTag theme={theme} label={historyEventLabel(entry.event)} tone={tone} />
              <FactoryText theme={theme} kind="small" tone="muted">
                {stageTitle(run, entry.stageId)} · {FACTORY_ROLE_LABELS[entry.role]} · {new Date(entry.at).toLocaleString()}
              </FactoryText>
            </View>
            <FactoryFormattedText theme={theme} text={entry.detail} kind="small" />
          </View>
        );
      }) : (
        <FactoryText theme={theme} tone="muted">暂无执行时间线记录。</FactoryText>
      )}
    </View>
  );
}

function StageRail({ theme, run, selected, onSelect }: {
  theme: FactoryTheme;
  run: FactoryRun;
  selected: FactoryStageId;
  onSelect(id: FactoryStageId): void;
}) {
  const flow = buildFlowView(run);
  const showRework = run.reworkCount > 0 || run.currentStageId === "rework";
  const items = [
    ...flow.nodes.map((node, index) => ({ node, badge: String(index + 1).padStart(2, "0") })),
    ...(showRework ? [{ node: flow.rework, badge: "↺" }] : []),
  ];

  return (
    <View style={{
      width: 220,
      flexShrink: 0,
      backgroundColor: theme.colors.surface1,
      borderColor: theme.colors.border,
      borderWidth: 1,
      borderRadius: 10,
      padding: 6,
      gap: 2,
    }}>
      {run.specialist && (
        <View style={{ paddingHorizontal: 8, paddingVertical: 6 }}>
          <FactoryText theme={theme} kind="small" tone="warning">架构专项复核中</FactoryText>
        </View>
      )}
      {items.map(({ node, badge }) => {
        const active = node.id === selected;
        return (
          <Pressable
            key={node.id}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            onPress={() => onSelect(node.id)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              paddingHorizontal: 8,
              paddingVertical: 8,
              borderRadius: 7,
              borderLeftWidth: active ? 2 : node.current ? 2 : 0,
              borderLeftColor: active ? theme.colors.accent : toneColor(theme, node.tone),
              backgroundColor: active ? theme.colors.surface2 : "transparent",
              opacity: pressed ? 0.78 : 1,
            })}
          >
            <StatusDot theme={theme} tone={node.tone} size={7} />
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                <FactoryText theme={theme} kind="small" tone="muted">{badge}</FactoryText>
                {node.gate && <Icon name="ShieldCheck" size={12} color={theme.colors.statusWarning} />}
                <FactoryText theme={theme} lines={1}>{node.title}</FactoryText>
              </View>
              <FactoryText theme={theme} kind="small" tone={node.current ? node.tone : "muted"} lines={1}>
                {FACTORY_ROLE_LABELS[node.role]} · {node.label}
              </FactoryText>
            </View>
          </Pressable>
        );
      })}
    </View>
  );
}

export function FactoryStageWorkspace({
  props, run, snapshot, readOnly, overview = true, workspaceArchived = false,
}: {
  props: PluginSurfaceProps;
  run: FactoryRun;
  snapshot: FactoryOverviewSnapshot;
  readOnly: boolean;
  overview?: boolean;
  workspaceArchived?: boolean;
}) {
  const { theme, layout, host } = props;
  const [viewState, setViewState] = useState<{ runId: string; mode: StageSubView }>({ runId: run.id, mode: "pipeline" });
  const [selection, setSelection] = useState<{ runId: string; stageId: FactoryStageId; current: FactoryStageId } | null>(null);
  const [width, setWidth] = useState(0);
  const mode: StageSubView = viewState.runId === run.id ? viewState.mode : "pipeline";
  const selected = selection?.runId === run.id ? selection : null;
  const stageId = selected?.stageId ?? run.currentStageId;
  const sideBySide = !layout.compact && width >= 620;

  function selectStage(next: FactoryStageId) {
    setSelection({ runId: run.id, stageId: next, current: run.currentStageId });
  }

  return (
    <View
      style={factoryStyles.stack}
      onLayout={({ nativeEvent }) => {
        const next = Math.round(nativeEvent.layout.width);
        setWidth(current => current === next ? current : next);
      }}
    >
      <View style={factoryStyles.row}>
        <SegmentedControl
          theme={theme}
          options={STAGE_SUB_VIEWS}
          value={mode}
          onChange={next => setViewState({ runId: run.id, mode: next })}
        />
        {mode === "pipeline" && selected && stageId !== run.currentStageId && (
          <FactoryGhostButton
            theme={theme}
            icon="CornerUpLeft"
            label={`回到当前阶段 · ${stageTitle(run, run.currentStageId)}`}
            onPress={() => selectStage(run.currentStageId)}
          />
        )}
      </View>

      <FactoryErrorBoundary theme={theme} label={mode} key={run.id + ":" + mode + (mode === "pipeline" ? ":" + stageId : "")}>
        {mode === "pipeline" && (
          sideBySide ? (
            <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 12 }}>
              <StageRail theme={theme} run={run} selected={stageId} onSelect={selectStage} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <FactoryStageDetail theme={theme} layout={layout} run={run} selected={stageId} />
              </View>
            </View>
          ) : (
            <View style={factoryStyles.stack}>
              <FactoryFlowchart theme={theme} layout={layout} run={run} selected={stageId} onSelect={selectStage} />
              <FactoryStageDetail theme={theme} layout={layout} run={run} selected={stageId} />
            </View>
          )
        )}
        {mode === "roster" && (
          <FactoryRoster
            {...props}
            readOnly={readOnly}
            run={run}
            snapshot={snapshot}
            hostId={host.id}
            overview={overview}
            workspaceArchived={workspaceArchived}
          />
        )}
        {mode === "timeline" && (
          <FactoryRunTimeline theme={theme} layout={layout} run={run} />
        )}
      </FactoryErrorBoundary>
    </View>
  );
}
