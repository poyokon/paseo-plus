import { openExternalUrl, useWorkspaceLayout, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { FACTORY_ROLE_LABELS, manualCompleteTarget, type FactoryRun } from "../../shared/factory";
import {
  IMPERIAL_COPY, isRunWorkspaceArchived, needsUserAttention, runStatusPresentation, runTitle, safeFactoryUrl,
  stageTitle, type FactoryTone,
} from "./model";
import {
  formatOverviewSubtitle,
  isDeletableRun,
  type OverviewDensity,
  type OverviewGroup,
} from "./overview-model";
import { FactoryGateCard, FactoryPermissionCard } from "./panel";
import { openFactoryPanel } from "./store";
import {
  FactoryButton, FactoryCard, FactoryErrorBoundary, FactoryLink, FactoryTag, FactoryText,
  factoryStyles, toneColor, type FactoryTheme,
} from "./ui";

function OverviewAction({ theme, label, icon, tone = "muted", onPress, disabled, expanded }: {
  theme: FactoryTheme;
  label: string;
  icon: string;
  tone?: FactoryTone;
  onPress(): void;
  disabled?: boolean;
  expanded?: boolean;
}) {
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled, expanded }} disabled={disabled}
    onPress={onPress} style={({ pressed }) => ({
      flexDirection: "row", alignItems: "center", alignSelf: "flex-start", gap: 5, maxWidth: "100%",
      minHeight: 30, paddingHorizontal: 6, borderRadius: 6,
      backgroundColor: pressed ? theme.colors.surface2 : undefined, opacity: disabled ? 0.45 : 1,
    })}>
    <Icon name={icon} size={14} color={toneColor(theme, tone)} />
    <FactoryText theme={theme} kind="small" tone={tone}>{label}</FactoryText>
  </Pressable>;
}

function OverviewBoardAction({ screenProps, run }: { screenProps: PluginScreenProps; run: FactoryRun }) {
  const { host, navigation, theme } = screenProps;
  const workspaceLayout = useWorkspaceLayout(run.workspaceId);
  const toast = useToast();

  function openBoard() {
    try {
      openFactoryPanel(workspaceLayout, run.id);
    } catch {
      toast.show("看板暂时不可用，请从工作区重试", { variant: "warning" });
    }
    navigation?.openWorkspace({ workspaceId: run.workspaceId, serverId: host.id });
  }

  return <OverviewAction theme={theme} label="看板" icon="FolderOpen" onPress={openBoard} />;
}

function OverviewPrAction({ theme, url, compact }: { theme: FactoryTheme; url: string; compact: boolean }) {
  const toast = useToast();

  async function openPr() {
    try {
      const safe = safeFactoryUrl(url);
      if (!safe) throw new Error("链接无效，仅支持不含登录信息的 HTTP 或 HTTPS 地址");
      await openExternalUrl(safe);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "无法打开链接");
    }
  }

  return compact ? <OverviewAction theme={theme} label="PR" icon="ExternalLink" onPress={() => void openPr()} /> :
    <FactoryLink theme={theme} label="PR" url={url} />;
}

function OverviewRun({ screenProps, run, workspaceArchived, density, readOnly, managing, selected,
  onInspect, onReviewOnDesk, onToggleSelect, onDeleteRun }: {
  screenProps: PluginScreenProps;
  run: FactoryRun;
  workspaceArchived: boolean;
  density: OverviewDensity;
  readOnly: boolean;
  managing: boolean;
  selected: boolean;
  onInspect(run: FactoryRun): void;
  onReviewOnDesk?: (run: FactoryRun) => void;
  onToggleSelect(runId: string): void;
  onDeleteRun(runId: string): Promise<void>;
}) {
  const { theme, layout, host, navigation } = screenProps;
  const { colors } = theme;
  const toast = useToast();
  const [openGateId, setOpenGateId] = useState<string | null>(null);
  const [deleteRevision, setDeleteRevision] = useState<number | null>(null);
  const [deleting, setDeleting] = useState(false);
  const deleteInFlight = useRef(false);
  const compact = density === "compact";
  const inlineActions = compact && !layout.compact;
  const attention = needsUserAttention(run);
  const deletable = isDeletableRun(run);
  const selectable = managing && deletable;
  const canDelete = !managing && !readOnly && deletable;
  const confirmingDelete = (canDelete || deleting) && deleteRevision === run.revision;
  if (deleteRevision !== null && !confirmingDelete) setDeleteRevision(null);
  const gate = run.pendingGate;
  const showDeskAction = Boolean(onReviewOnDesk && attention && !managing);
  const showInlineGate = !onReviewOnDesk && gate !== null;
  const gateExpanded = showInlineGate && openGateId === gate.id;
  const [label, tone] = runStatusPresentation(run);
  const title = runTitle(run);
  const subtitle = formatOverviewSubtitle(run);
  const stage = `${stageTitle(run, run.currentStageId)} · ${FACTORY_ROLE_LABELS[run.currentRole]}`;
  const stageDetail = run.reworkCount > 0 ? `${stage} · 返工 ${run.reworkCount}/${run.maxAutoRework}` : stage;
  const updatedAt = new Date(run.updatedAt).toLocaleString(undefined, compact ? {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  } : undefined);

  async function confirmDelete() {
    if (!confirmingDelete || deleteInFlight.current) return;
    deleteInFlight.current = true;
    setDeleting(true);
    try {
      await onDeleteRun(run.id);
      setDeleteRevision(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "无法删除历史记录");
    } finally {
      deleteInFlight.current = false;
      setDeleting(false);
    }
  }

  const info = <>
    {managing && <View style={{ opacity: selectable ? 1 : 0.35 }}>
      <Icon name={selectable && selected ? "CheckSquare" : "Square"} size={17}
        color={selectable && selected ? colors.accent : colors.foregroundMuted} />
    </View>}
    <View style={{ flex: 1, minWidth: 0, gap: compact ? 4 : 8 }}>
      <View style={{ flexDirection: "row", flexWrap: compact ? "nowrap" : "wrap", alignItems: "center", gap: 6 }}>
        <FactoryTag theme={theme} label={label} tone={tone} />
        {workspaceArchived && <FactoryTag theme={theme} label="已归档" icon="Archive" tone="muted" />}
        <FactoryText theme={theme} kind={compact ? "body" : "title"} lines={compact ? 1 : undefined}>{title}</FactoryText>
      </View>
      {compact ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {subtitle ? <View style={{ flexShrink: 1, minWidth: 0, maxWidth: "42%" }}>
            <FactoryText theme={theme} kind="small" tone="muted" lines={1}>{subtitle}</FactoryText>
          </View> : null}
          <View style={{ flex: 1, minWidth: 0 }}>
            <FactoryText theme={theme} kind="small" tone="muted" lines={1}>{stageDetail}</FactoryText>
          </View>
          <FactoryText theme={theme} kind="small" tone="muted" lines={1}>{updatedAt}</FactoryText>
        </View>
      ) : <>
        {subtitle ? <FactoryText theme={theme} kind="small" tone="muted">{subtitle}</FactoryText> : null}
        <FactoryText theme={theme}>{stageDetail}</FactoryText>
        <FactoryText theme={theme} kind="small" tone="muted">
          更新于 {updatedAt}{run.completedAt ? ` · 结束于 ${new Date(run.completedAt).toLocaleString()}` : ""}
        </FactoryText>
      </>}
    </View>
  </>;
  const infoStyle = { flexDirection: "row", alignItems: "center", gap: 8, flex: inlineActions ? 1 : undefined, minWidth: 0 } as const;
  const main = compact || managing ? (
    <Pressable accessibilityRole={managing ? "checkbox" : "button"}
      accessibilityLabel={managing && !deletable ? `${title} · 仅可选择终态记录` : undefined}
      accessibilityState={managing ? { checked: selectable && selected, disabled: !selectable } : undefined}
      disabled={managing && !selectable}
      onPress={() => {
        if (!managing) onInspect(run);
        else if (selectable) onToggleSelect(run.id);
      }} style={({ pressed }) => ({ ...infoStyle, opacity: pressed ? 0.7 : 1 })}>
      {info}
    </Pressable>
  ) : <View style={infoStyle}>{info}</View>;

  const gateLabel = gateExpanded ? "收起确认" : "处理确认";
  const toggleGate = () => setOpenGateId(gateExpanded ? null : gate?.id ?? null);
  const actions = <>
    {!compact && !managing && <FactoryButton theme={theme} icon="FileText" label={IMPERIAL_COPY.ctaBoard} onPress={() => onInspect(run)} />}
    {showDeskAction && onReviewOnDesk && (
      <FactoryButton theme={theme} size={compact ? "sm" : "default"} variant="primary" icon="ShieldCheck"
        label={IMPERIAL_COPY.ctaReview} onPress={() => onReviewOnDesk(run)} />
    )}
    {showInlineGate && (compact || gateExpanded || readOnly || (workspaceArchived && !manualCompleteTarget(run)) ? (
      <OverviewAction theme={theme} label={gateLabel} icon="ShieldCheck" tone="warning"
        expanded={gateExpanded} onPress={toggleGate} />
    ) : <FactoryButton theme={theme} label={gateLabel} icon="ShieldCheck" variant="primary" onPress={toggleGate} />)}
    {!workspaceArchived && <OverviewBoardAction screenProps={screenProps} run={run} />}
    {run.prUrl && <OverviewPrAction theme={theme} url={run.prUrl} compact={compact} />}
    {canDelete && !confirmingDelete && <OverviewAction theme={theme} label="删除" icon="Trash2" tone="danger"
      disabled={deleting} onPress={() => setDeleteRevision(run.revision)} />}
  </>;

  const actionBar = (!compact && !managing) || showDeskAction || showInlineGate || !workspaceArchived || run.prUrl || (canDelete && !confirmingDelete) ? (
    <View style={{ ...factoryStyles.row, gap: compact ? 4 : 8, maxWidth: inlineActions ? "46%" : undefined }}>{actions}</View>
  ) : null;
  const content = <>
    {inlineActions ? <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>{main}{actionBar}</View> : <>{main}{actionBar}</>}
    {confirmingDelete && <FactoryCard theme={theme} compact tone="danger">
      <FactoryText theme={theme} kind="small" tone="danger">确认删除这条历史记录？</FactoryText>
      <View style={factoryStyles.row}>
        <FactoryButton theme={theme} label={deleting ? "正在删除…" : "确认删除"} variant="danger" disabled={deleting}
          onPress={() => void confirmDelete()} />
        <FactoryButton theme={theme} label="取消" disabled={deleting} onPress={() => setDeleteRevision(null)} />
      </View>
    </FactoryCard>}
    {!onReviewOnDesk && run.pendingPermission && <FactoryErrorBoundary key={run.pendingPermission.permissionId} label="待授权" theme={theme}>
      <FactoryPermissionCard overview workspaceArchived={workspaceArchived} host={host} theme={theme} layout={layout}
        navigation={navigation} run={run} readOnly={readOnly} />
    </FactoryErrorBoundary>}
    {gateExpanded && gate && <FactoryErrorBoundary key={gate.id} label="待确认" theme={theme}>
      <FactoryGateCard theme={theme} layout={layout} run={run} readOnly={readOnly} workspaceArchived={workspaceArchived} />
    </FactoryErrorBoundary>}
  </>;

  if (!compact) return <FactoryCard theme={theme} compact={layout.compact}
    tone={attention ? "warning" : undefined}>{content}</FactoryCard>;

  return <View style={{
    backgroundColor: colors.surface1, borderWidth: 1, borderColor: selected ? colors.accent : colors.border,
    borderLeftWidth: attention ? 3 : 1,
    borderLeftColor: attention ? colors.statusWarning : selected ? colors.accent : colors.border,
    borderRadius: 10, paddingVertical: 10, paddingHorizontal: 12, gap: 4,
  }}>{content}</View>;
}

export function FactoryOverviewSection({
  screenProps, group, activeWorkspaceIds, hostOnline, density, readOnly,
  managing, selectedIds, collapsed, visibleLimit,
  onToggleCollapse, onShowMore, onInspect, onReviewOnDesk, onToggleSelect, onDeleteRun,
}: {
  screenProps: PluginScreenProps;
  group: OverviewGroup;
  activeWorkspaceIds: ReadonlySet<string>;
  hostOnline: boolean;
  density: OverviewDensity;
  readOnly: boolean;
  managing: boolean;
  selectedIds: ReadonlySet<string>;
  collapsed: boolean;
  visibleLimit: number;
  onToggleCollapse(): void;
  onShowMore(): void;
  onInspect(run: FactoryRun): void;
  onReviewOnDesk?: (run: FactoryRun) => void;
  onToggleSelect(runId: string): void;
  onDeleteRun(runId: string): Promise<void>;
}) {
  const { theme } = screenProps;
  const remaining = group.runs.length - visibleLimit;

  return <View style={{ gap: density === "compact" ? 6 : 10 }}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: !collapsed }} onPress={onToggleCollapse}
      style={({ pressed }) => ({ ...factoryStyles.row, minHeight: 32, opacity: pressed ? 0.7 : 1 })}>
      <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} size={16} color={theme.colors.foregroundMuted} />
      <FactoryText theme={theme} kind="title">{group.title}</FactoryText>
      <FactoryTag theme={theme} label={String(group.runs.length)} tone={group.tone} />
    </Pressable>
    {!collapsed && <>
      {group.runs.slice(0, visibleLimit).map(run => (
        <OverviewRun key={run.id} screenProps={screenProps} run={run} density={density} readOnly={readOnly}
          workspaceArchived={isRunWorkspaceArchived(run.workspaceId, activeWorkspaceIds, hostOnline)}
          managing={managing} selected={selectedIds.has(run.id)} onInspect={onInspect}
          onReviewOnDesk={onReviewOnDesk} onToggleSelect={onToggleSelect} onDeleteRun={onDeleteRun} />
      ))}
      {remaining > 0 && <OverviewAction theme={theme} icon="ChevronDown"
        label={`展开更多（剩余 ${remaining} 条）`} onPress={onShowMore} />}
    </>}
  </View>;
}
