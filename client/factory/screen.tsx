import type { PluginTheme } from "@getpaseo/plugin";
import {
  openExternalUrl,
  useWorkspaceLayout,
  type PluginScreenProps,
  type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, Text, View, type LayoutChangeEvent } from "react-native";
import {
  FACTORY_SCREEN_ID,
  isFactoryWaitingRun,
  type FactoryRunSafety,
  type FactoryRun,
} from "../../shared/factory";
import { Button, ConfirmBar, Notice, SearchField, StatusDot } from "../ui/primitives";
import { alphaHex, createUiTokens, font, radius, space, stroke } from "../ui/tokens";
import { FactoryArtifactBench } from "./artifact-bench";
import {
  batchCleanupRows,
  batchSkipLabel,
  buildArtifactStats,
  buildKanbanColumns,
  buildRunProgress,
  buildRunSessions,
  formatCompactTime,
  primaryConversationAgentId,
  resolveWorkbenchSelection,
  runProjectDisplayLabel,
  runTitle,
  sessionSelectionId,
  summarizeSidebarIndicators,
  type KanbanColumn,
  type KanbanColumnKey,
  type RunSessionItem,
} from "./model";
import {
  CompactProgressBar,
  FactorySessionDetailView,
  useLiveSession,
} from "./session-detail";
import { FactorySettingsScreen } from "./settings";
import { FactoryStartModal } from "./start-modal";
import { openFactoryPanel, useFactoryFeed, type FactoryFeed } from "./store";

const DUAL_PANE_MIN_WIDTH = 840;
const KANBAN_BOARD_MIN_WIDTH = 920;
const RAIL_WIDTH = 320;
const BOARD_MAX_WIDTH = 1360;

export function isDualPaneWorkbench(compact: boolean, width: number): boolean {
  return !compact && Number.isFinite(width) && width >= DUAL_PANE_MIN_WIDTH;
}

export function FactorySidebarItem({
  theme,
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  const feed = useFactoryFeed();
  const t = createUiTokens(theme);
  const summary = summarizeSidebarIndicators(feed.runs);
  return (
    <SidebarRow
      icon="Factory"
      label="软件工厂"
      active={currentScreen?.screenId === FACTORY_SCREEN_ID}
      onPress={() => openScreen({ screenId: FACTORY_SCREEN_ID })}
      trailing={
        summary.items.length > 0 ? (
          <View
            accessibilityLabel={summary.accessibilityLabel}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              flexShrink: 0,
            }}
          >
            {summary.items.map((item) => (
              <View
                key={item.key}
                accessibilityLabel={`${item.label} ${item.count}`}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 3,
                }}
              >
                <StatusDot theme={theme} tone={item.tone} size={6} />
                <Text
                  style={{
                    color: item.key === "waiting" ? t.warning : t.muted,
                    fontSize: 11,
                    fontWeight: item.key === "waiting" ? "600" : "500",
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {item.count}
                </Text>
              </View>
            ))}
          </View>
        ) : null
      }
    />
  );
}

function ViewModeToggle({
  theme,
  value,
  onChange,
}: {
  theme: PluginTheme;
  value: "split" | "board";
  onChange(next: "split" | "board"): void;
}) {
  const t = createUiTokens(theme);
  const options: readonly (readonly ["split" | "board", string])[] = [
    ["split", "工作台"],
    ["board", "看板"],
  ];
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        backgroundColor: t.surface1,
        borderWidth: stroke.thin,
        borderColor: t.border,
        borderRadius: radius.medium,
        padding: 2,
        gap: 2,
      }}
    >
      {options.map(([id, label]) => {
        const active = value === id;
        return (
          <Pressable
            key={id}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            onPress={() => onChange(id)}
            style={({ pressed }) => ({
              paddingHorizontal: 10,
              paddingVertical: 5,
              borderRadius: radius.small,
              backgroundColor: active ? t.surface2 : pressed ? t.surface2 : "transparent",
            })}
          >
            <Text
              style={{
                color: active ? t.foreground : t.muted,
                fontSize: font.small,
                fontWeight: active ? "600" : "500",
              }}
            >
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function MonoNewButton({
  theme,
  label,
  disabled,
  onPress,
}: {
  theme: PluginTheme;
  label: string;
  disabled?: boolean;
  onPress(): void;
}) {
  const t = createUiTokens(theme);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 5,
        minHeight: 34,
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: radius.medium,
        backgroundColor: disabled ? t.surface2 : t.foreground,
        opacity: disabled ? 0.5 : pressed ? 0.82 : 1,
      })}
    >
      <Icon name="Plus" size={14} color={disabled ? t.muted : t.surface0} />
      <Text style={{ color: disabled ? t.muted : t.surface0, fontSize: font.small, fontWeight: "600" }}>
        {label}
      </Text>
    </Pressable>
  );
}

function LiveTreeSessionRow({
  theme,
  session: baseSession,
  selected,
  onSelect,
}: {
  theme: PluginTheme;
  session: RunSessionItem;
  selected: boolean;
  onSelect(): void;
}) {
  const t = createUiTokens(theme);
  const sessionItem = useLiveSession(baseSession);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel={`${sessionItem.roleLabel}会话 ${sessionItem.statusLabel}`}
      onPress={onSelect}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: space.xs,
        paddingLeft: 28,
        paddingRight: 14,
        paddingVertical: 6,
        borderLeftWidth: selected ? 2 : 0,
        borderLeftColor: selected ? t.accent : "transparent",
        backgroundColor: selected ? t.surface2 : pressed ? t.surface2 : "transparent",
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
        <StatusDot theme={theme} tone={sessionItem.tone} size={6} />
        <Text
          numberOfLines={1}
          style={{
            color: selected ? t.foreground : t.muted,
            fontSize: 12,
            fontWeight: selected ? "600" : "500",
          }}
        >
          {sessionItem.roleLabel}
        </Text>
        <Text numberOfLines={1} style={{ color: t.muted, fontSize: 11, flexShrink: 1 }}>
          · {sessionItem.statusLabel}
        </Text>
      </View>
      {sessionItem.updatedAt ? (
        <Text style={{ color: t.muted, fontSize: 10, fontVariant: ["tabular-nums"], flexShrink: 0 }}>
          {formatCompactTime(sessionItem.updatedAt)}
        </Text>
      ) : null}
    </Pressable>
  );
}

function KanbanTaskCard({
  theme,
  run,
  selected,
  selectedSessionAgentId = null,
  sessions = [],
  showSessionTree = false,
  expanded = false,
  first = false,
  onSelect,
  onSelectSession,
  onToggleExpand,
  onOpenChat,
  archiveAction,
}: {
  theme: PluginTheme;
  run: FactoryRun;
  selected: boolean;
  selectedSessionAgentId?: string | null;
  sessions?: readonly RunSessionItem[];
  showSessionTree?: boolean;
  expanded?: boolean;
  first?: boolean;
  onSelect(): void;
  onSelectSession?: (agentId: string) => void;
  onToggleExpand?: () => void;
  onOpenChat?: () => void;
  archiveAction?: {
    label: string;
    icon: "Archive" | "RotateCcw";
    disabled?: boolean;
    onPress(): void;
  };
}) {
  const t = createUiTokens(theme);
  const workspaceLayout = useWorkspaceLayout(run.workspaceId);
  const stats = buildArtifactStats(run);
  const progress = buildRunProgress(run);
  const projectLabel = runProjectDisplayLabel(run);
  const timeLabel = formatCompactTime(run.updatedAt);
  const metaLabel = [stats.teamPulse.roleLabel, projectLabel, timeLabel].filter(Boolean).join(" · ");
  const hasTreeChildren = showSessionTree && sessions.length > 0;
  const runHeaderSelected = selected && !selectedSessionAgentId;
  const multiRepoPrs = (run.repos ?? []).filter((repo) => Boolean(repo.prNumber || repo.prUrl));
  const mergeNeedsReview = run.status === "interrupted" || run.status === "failed";
  const allMultiRepoPrsMerged =
    !mergeNeedsReview && multiRepoPrs.length > 1 &&
    multiRepoPrs.every((repo) => {
      if (repo.merged) return true;
      const delivered = run.delivery?.repos?.find((item) => item.projectId === repo.projectId);
      return Boolean(delivered?.merged);
    });

  return (
    <View
      style={{
        borderTopWidth: first ? 0 : stroke.thin,
        borderTopColor: t.border,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected: runHeaderSelected }}
        onPress={onSelect}
        style={({ pressed }) => ({
          backgroundColor: runHeaderSelected ? t.surface2 : pressed ? t.surface2 : "transparent",
          borderLeftWidth: runHeaderSelected ? 2 : 0,
          borderLeftColor: runHeaderSelected ? alphaHex(t.foreground, 0.72) : "transparent",
          paddingHorizontal: 14,
          paddingVertical: 11,
          gap: 6,
        })}
      >
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm }}>
          <View style={{ paddingTop: 6 }}>
            <StatusDot theme={theme} tone={stats.teamPulse.dotTone} size={7} />
          </View>
          <Text
            numberOfLines={2}
            style={{
              color: t.foreground,
              fontSize: 13,
              lineHeight: 19,
              fontWeight: selected ? "700" : "600",
              flex: 1,
            }}
          >
            {runTitle(run)}
          </Text>
          {hasTreeChildren && onToggleExpand ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={expanded ? "收起会话列表" : "展开会话列表"}
              onPress={(event) => {
                event.stopPropagation?.();
                onToggleExpand();
              }}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 2,
                paddingHorizontal: 4,
                paddingVertical: 2,
              }}
            >
              <Text style={{ color: t.muted, fontSize: 11, fontVariant: ["tabular-nums"] }}>
                {sessions.length}
              </Text>
              <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={12} color={t.muted} />
            </Pressable>
          ) : null}
        </View>

        <View style={{ paddingLeft: 15, gap: 4 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <View style={{ flex: 1 }}>
              <CompactProgressBar theme={theme} percent={progress.percent} tone={progress.tone} height={3} />
            </View>
            <Text style={{ color: t.muted, fontSize: 10, fontVariant: ["tabular-nums"] }}>
              {progress.percent}%
            </Text>
          </View>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.xs, paddingLeft: 15 }}>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6, flex: 1, minWidth: 0 }}>
            <Text numberOfLines={1} style={{ color: t.muted, fontSize: 11, flexShrink: 1, fontVariant: ["tabular-nums"] }}>
              {metaLabel}
            </Text>
            {run.executionKind === "git-code" && stats.fileCount > 0 ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                <Text style={{ color: t.muted, fontSize: 11, fontVariant: ["tabular-nums"] }}>
                  {stats.fileCount}f
                </Text>
                {stats.insertions > 0 ? (
                  <Text style={{ color: t.success, fontSize: 11, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
                    +{stats.insertions}
                  </Text>
                ) : null}
                {stats.deletions > 0 ? (
                  <Text style={{ color: t.danger, fontSize: 11, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
                    -{stats.deletions}
                  </Text>
                ) : null}
              </View>
            ) : null}
            {stats.totalChecks > 0 ? (
              <Text
                style={{
                  color: stats.checkBadgeTone === "success" ? t.success : stats.checkBadgeTone === "danger" ? t.danger : t.muted,
                  fontSize: 11,
                  fontWeight: "600",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {stats.checkBadgeLabel}
              </Text>
            ) : null}
            {stats.previewUrl ? (
              <Text style={{ color: t.foreground, fontSize: 11, fontWeight: "600" }}>● 预览</Text>
            ) : null}
            {multiRepoPrs.length > 1 ? (
              <Text
                style={{
                  color: allMultiRepoPrsMerged ? t.success : t.foreground,
                  fontSize: 11,
                  fontWeight: "600",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {multiRepoPrs.length} PR
              </Text>
            ) : run.prNumber || run.delivery?.prNumber ? (
              <Text style={{ color: run.delivery?.merged && !mergeNeedsReview ? t.success : t.foreground, fontSize: 11, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
                PR #{run.delivery?.prNumber ?? run.prNumber}
              </Text>
            ) : run.autopilot && run.phase !== "done" && run.phase !== "canceled" ? (
              <Text style={{ color: t.muted, fontSize: 11, fontWeight: "500" }}>全自动</Text>
            ) : null}
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
            {archiveAction ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={archiveAction.label}
                disabled={archiveAction.disabled}
                onPress={(event) => {
                  event.stopPropagation?.();
                  archiveAction.onPress();
                }}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 3,
                  paddingHorizontal: 6,
                  paddingVertical: 3,
                  borderRadius: radius.small,
                  borderWidth: stroke.thin,
                  borderColor: t.border,
                  backgroundColor: pressed ? t.surface2 : t.surface0,
                  opacity: archiveAction.disabled ? 0.45 : 1,
                })}
              >
                <Icon name={archiveAction.icon} size={11} color={t.muted} />
                <Text style={{ color: t.muted, fontSize: 11, fontWeight: "500" }}>
                  {archiveAction.label}
                </Text>
              </Pressable>
            ) : null}
            {onOpenChat ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="进入对话处理"
                onPress={(event) => {
                  event.stopPropagation?.();
                  try {
                    openFactoryPanel(workspaceLayout, run.id);
                  } catch {
                  }
                  onOpenChat();
                }}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  paddingHorizontal: 7,
                  paddingVertical: 3,
                  borderRadius: radius.small,
                  borderWidth: stroke.thin,
                  borderColor: t.border,
                  backgroundColor: pressed ? t.surface2 : t.surface0,
                })}
              >
                <Icon name="MessageSquare" size={11} color={t.foreground} />
                <Text style={{ color: t.foreground, fontSize: 11, fontWeight: "500" }}>对话</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </Pressable>

      {hasTreeChildren && expanded && onSelectSession ? (
        <View
          style={{
            borderTopWidth: stroke.thin,
            borderTopColor: alphaHex(t.border, 0.7),
            backgroundColor: alphaHex(t.surface0, 0.55),
            paddingVertical: 4,
          }}
        >
          {sessions.map((sessionItem) => (
            <LiveTreeSessionRow
              key={sessionItem.agentId}
              theme={theme}
              session={sessionItem}
              selected={selected && selectedSessionAgentId === sessionItem.agentId}
              onSelect={() => onSelectSession(sessionItem.agentId)}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function SelectedRunBenchPane({
  props,
  run,
  sessions,
  selectedAgentId,
  readOnly,
  onSelectOverview,
  onSelectSession,
}: {
  props: PluginScreenProps;
  run: FactoryRun;
  sessions: readonly RunSessionItem[];
  selectedAgentId: string | null;
  readOnly: boolean;
  onSelectOverview(): void;
  onSelectSession(agentId: string): void;
}) {
  const { theme, layout, host, navigation } = props;
  const toast = useToast();
  const workspaceLayout = useWorkspaceLayout(run.workspaceId);

  function openAgent(agentId: string) {
    try {
      openFactoryPanel(workspaceLayout, run.id);
    } catch {
    }
    if (navigation) {
      navigation.openAgent({ agentId, serverId: host.id });
      return;
    }
    try {
      workspaceLayout.open(
        { panelId: "paseo/agent", params: { agentId } },
        { placement: { type: "focused" } },
      );
    } catch {
      toast.error("无法打开会话");
    }
  }

  const activeSession = selectedAgentId
    ? sessions.find((item) => item.agentId === selectedAgentId) ?? {
        agentId: selectedAgentId,
        slot: null,
        roleLabel: "会话",
        title: "任务会话",
        status: "idle" as const,
        statusLabel: "已结束",
        tone: "muted" as const,
        isActive: false,
        modelLabel: null,
        summary: null,
        updatedAt: run.updatedAt,
        eventCount: 0,
      }
    : null;

  return (
    <ScrollView
      style={{ flex: 1 }}
      contentContainerStyle={{
        padding: layout.compact ? space.md : space.xl,
        maxWidth: 860,
        width: "100%",
        alignSelf: "center",
      }}
    >
      {activeSession ? (
        <FactorySessionDetailView
          key={`${run.id}:${activeSession.agentId}`}
          theme={theme}
          run={run}
          session={activeSession}
          allSessions={sessions}
          readOnly={readOnly}
          onBackToRun={onSelectOverview}
          onSelectSession={onSelectSession}
          onOpenAgent={openAgent}
        />
      ) : (
        <FactoryArtifactBench
          key={run.id}
          theme={theme}
          run={run}
          readOnly={readOnly}
          showTitle
          sessions={sessions}
          onSelectSession={onSelectSession}
          onOpenAgent={openAgent}
        />
      )}
    </ScrollView>
  );
}

type BatchCleanupInspection = {
  runs: readonly FactoryRun[];
  safety?: FactoryRunSafety[];
  error?: string;
};

function BatchCleanupDialog({ theme, feed, inspection, readOnly, onClose }: {
  theme: PluginTheme;
  feed: FactoryFeed;
  inspection: BatchCleanupInspection;
  readOnly: boolean;
  onClose(): void;
}) {
  const t = createUiTokens(theme);
  const [skips, setSkips] = useState<FactoryRunSafety[]>([]);
  const [selected, setSelected] = useState<string[] | null>(null);
  const [finished, setFinished] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [receipt, setReceipt] = useState<string[]>([]);
  const [error, setError] = useState("");
  const loading = !inspection.safety && !inspection.error;
  const errorMessage = error || inspection.error;
  const rows = batchCleanupRows(inspection.runs, [...(inspection.safety ?? []), ...skips])
    .filter((row) => !finished.includes(row.runId));
  const blocked = readOnly || loading || busy;
  const safeIds = rows.filter((row) => row.safe).map((row) => row.runId);
  const ids = selected ? selected.filter((id) => safeIds.includes(id)) : safeIds.slice(0, 50);

  async function submit(permanent: boolean) {
    if (blocked || ids.length === 0) return;
    setBusy(true);
    setConfirmDelete(false);
    setError("");
    setReceipt([]);
    try {
      const result = permanent
        ? await feed.deleteRuns({ runIds: ids, protectPendingWorktrees: true })
        : await feed.discardRuns({ runIds: ids });
      const succeeded = "deletedIds" in result ? result.deletedIds : result.discardedIds;
      setFinished((previous) => [...previous, ...succeeded]);
      setSelected([]);
      setSkips((previous) => [...previous, ...(result.skipped ?? []).map(({ runId, reason }) => ({
        runId, worktreeStatus: "unknown" as const, skipReason: reason,
      }))]);
      setReceipt([
        `${permanent ? "已永久删除记录" : "已放弃并归档"} ${succeeded.length} 项，跳过 ${result.skippedIds.length} 项`,
        ...result.skippedIds.map((id) => {
          const title = rows.find((row) => row.runId === id)?.title ?? id;
          return `${title}：${batchSkipLabel(result.skipped?.find((item) => item.runId === id)?.reason)}`;
        }),
      ]);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open title="批量清理待处理任务" onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <Modal.Content>
        <View style={{ gap: space.sm }}>
          {loading ? <Text style={{ color: t.muted }}>正在检查工作树…</Text> : null}
          {errorMessage ? <Notice theme={theme} tone="danger" message={errorMessage} /> : null}
          {receipt.map((line, index) => <Notice key={index} theme={theme} message={line} />)}
          {rows.map((row) => {
            const checked = ids.includes(row.runId);
            const disabled = blocked || !row.safe || confirmDelete || (!checked && ids.length >= 50);
            return (
              <View key={row.runId} style={{ gap: space.xs, padding: space.sm, backgroundColor: t.surface1, borderRadius: radius.small }}>
                <Pressable accessibilityRole="checkbox" accessibilityLabel={row.title}
                  accessibilityState={{ checked, disabled }} disabled={disabled} onPress={() =>
                    setSelected(checked ? ids.filter((id) => id !== row.runId) : [...ids, row.runId])
                  }>
                  <Text style={{ color: t.foreground }}>{checked ? "☑" : "☐"} {row.title}</Text>
                  <Text style={{ color: row.safe ? t.muted : t.warning }}>
                    {row.status} · {row.worktreeLabel}{row.skipLabel ? ` · ${row.skipLabel}` : ""}
                  </Text>
                </Pressable>
                {row.prUrl ? <Pressable accessibilityRole="link" onPress={() => {
                  if (row.prUrl) void openExternalUrl(row.prUrl).catch((cause) => setError(String(cause)));
                }}><Text style={{ color: t.info }}>打开 PR</Text></Pressable> : null}
              </View>
            );
          })}
          <Text style={{ color: t.muted }}>已选 {ids.length} 项，每次最多 50 项</Text>
          {confirmDelete ? (
            <ConfirmBar theme={theme} message={`永久删除选中的 ${ids.length} 条任务记录，操作无法撤销。`}
              label="确认永久删除" disabled={blocked || !ids.length} onConfirm={() => void submit(true)}
              onCancel={() => setConfirmDelete(false)} />
          ) : (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
              <Button theme={theme} variant="primary" label="放弃并归档（保留代码）"
                disabled={blocked || !ids.length} onPress={() => void submit(false)} />
              <Button theme={theme} variant="danger" label="永久删除记录（保留代码）"
                disabled={blocked || !ids.length} onPress={() => setConfirmDelete(true)} />
            </View>
          )}
        </View>
      </Modal.Content>
    </Modal>
  );
}

function KanbanColumnView({
  theme,
  column,
  onSelect,
  onOpenChat,
  onArchiveRun,
  onArchiveAll,
  onBatchCleanup,
  readOnly = false,
}: {
  theme: PluginTheme;
  column: KanbanColumn;
  onSelect(id: string): void;
  onOpenChat(run: FactoryRun): void;
  onArchiveRun?: (runId: string) => void;
  onArchiveAll?: () => void;
  onBatchCleanup?: () => void;
  readOnly?: boolean;
}) {
  const t = createUiTokens(theme);
  return (
    <View
      style={{
        flex: 1,
        minWidth: 260,
        minHeight: 320,
        backgroundColor: t.surface1,
        borderWidth: stroke.thin,
        borderColor: t.border,
        borderRadius: radius.large,
        overflow: "hidden",
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 14,
          paddingVertical: 11,
          borderBottomWidth: stroke.thin,
          borderBottomColor: t.border,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
          <StatusDot theme={theme} tone={column.tone} size={7} />
          <Text style={{ color: t.foreground, fontSize: 13, fontWeight: "700" }}>
            {column.title}
          </Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          {onArchiveAll || onBatchCleanup ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={onBatchCleanup ? "批量清理" : "全部归档已完成任务"}
              disabled={readOnly}
              onPress={onBatchCleanup ?? onArchiveAll}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 7,
                paddingVertical: 3,
                borderRadius: radius.small,
                borderWidth: stroke.thin,
                borderColor: t.border,
                backgroundColor: pressed ? t.surface2 : t.surface0,
                opacity: readOnly ? 0.45 : 1,
              })}
            >
              <Icon name="Archive" size={11} color={t.muted} />
              <Text style={{ color: t.muted, fontSize: 11, fontWeight: "500" }}>{onBatchCleanup ? "批量清理" : "全部归档"}</Text>
            </Pressable>
          ) : null}
          <Text style={{ color: t.muted, fontSize: 12, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
            {column.runs.length}
          </Text>
        </View>
      </View>

      {column.runs.length === 0 ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", paddingVertical: space.xxl }}>
          <Text style={{ color: t.muted, fontSize: font.small }}>暂无任务</Text>
        </View>
      ) : (
        <View>
          {column.runs.map((run, idx) => (
            <KanbanTaskCard
              key={run.id}
              theme={theme}
              run={run}
              selected={false}
              first={idx === 0}
              onSelect={() => onSelect(run.id)}
              onOpenChat={() => onOpenChat(run)}
              archiveAction={
                column.key === "done" && onArchiveRun
                  ? {
                      label: "归档",
                      icon: "Archive",
                      disabled: readOnly,
                      onPress: () => onArchiveRun(run.id),
                    }
                  : undefined
              }
            />
          ))}
        </View>
      )}
    </View>
  );
}

export function FactoryScreen(props: PluginScreenProps) {
  const { theme, layout, host, params, navigation } = props;
  const t = createUiTokens(theme);
  const feed = useFactoryFeed();

  const [containerWidth, setContainerWidth] = useState(0);
  const [query, setQuery] = useState("");
  const [cleanupInspection, setCleanupInspection] = useState<BatchCleanupInspection | null>(null);
  const [lastParamRunId, setLastParamRunId] = useState<string | undefined>(params.runId);
  const [selectedId, setSelectedId] = useState<string | null>(params.runId ?? null);
  const [viewMode, setViewMode] = useState<"split" | "board">("split");
  const [narrowDetailOpen, setNarrowDetailOpen] = useState(Boolean(params.runId));
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [collapsedCols, setCollapsedCols] = useState<Partial<Record<KanbanColumnKey, boolean>>>({});
  const [expandedRunIds, setExpandedRunIds] = useState<Record<string, boolean>>({});
  const [startOpen, setStartOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  if (params.runId !== lastParamRunId) {
    setLastParamRunId(params.runId);
    if (params.runId) {
      setSelectedId(params.runId);
      setViewMode("split");
      setNarrowDetailOpen(true);
    }
  }

  const readOnly = feed.connectionState !== "connected" || Boolean(feed.error);
  const board = useMemo(
    () => buildKanbanColumns(feed.runs, query),
    [feed.runs, query],
  );
  const fallbackQueue = useMemo(
    () => ({
      needsYou: board.columns[1].runs,
      active: board.columns[0].runs,
      completed: board.columns[2].runs,
    }),
    [board],
  );
  const selection = resolveWorkbenchSelection(selectedId, feed.runs, fallbackQueue);
  const effectiveSelectedRunId =
    selection?.kind === "run" || selection?.kind === "session" ? selection.runId : null;
  const effectiveSelectedSessionAgentId =
    selection?.kind === "session" ? selection.agentId : null;
  const selectedRun = effectiveSelectedRunId
    ? feed.runs.find((item) => item.id === effectiveSelectedRunId) ?? null
    : null;
  const sessionsByRunId = useMemo(() => {
    const map = new Map<string, RunSessionItem[]>();
    for (const run of feed.runs) {
      map.set(run.id, buildRunSessions(run, feed.profiles, feed.slotBindings));
    }
    return map;
  }, [feed.runs, feed.profiles, feed.slotBindings]);
  const selectedRunSessions = selectedRun ? sessionsByRunId.get(selectedRun.id) ?? [] : [];

  const dualPane = isDualPaneWorkbench(layout.compact, containerWidth);
  const canShowBoard = !layout.compact && containerWidth >= KANBAN_BOARD_MIN_WIDTH;

  function handleLayout(event: LayoutChangeEvent) {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    if (nextWidth > 0 && nextWidth !== containerWidth) {
      setContainerWidth(nextWidth);
    }
  }

  function handleSelect(id: string) {
    setSelectedId(id);
    if (dualPane) {
      setViewMode("split");
    } else {
      setNarrowDetailOpen(true);
    }
  }

  function handleSelectSession(runId: string, agentId: string) {
    setExpandedRunIds((prev) => ({ ...prev, [runId]: true }));
    handleSelect(sessionSelectionId(runId, agentId));
  }

  function openRunChat(run: FactoryRun) {
    const agentId = primaryConversationAgentId(run);
    if (agentId && navigation) {
      navigation.openAgent({ agentId, serverId: host.id });
      return;
    }
    navigation?.openWorkspace({ workspaceId: run.workspaceId, serverId: host.id });
  }

  async function handleArchiveRuns(runIds: readonly string[], archived: boolean) {
    if (readOnly || runIds.length === 0) return;
    try {
      const result = await feed.archiveRuns({ runIds: [...runIds], archived });
      if (archived && effectiveSelectedRunId && result.archivedIds.includes(effectiveSelectedRunId)) {
        setSelectedId(null);
      }
    } catch {
    }
  }

  const doneRunIds = board.columns[2].runs.map((item) => item.id);
  const waitingRuns = board.columns[1].runs.filter(isFactoryWaitingRun);
  async function openBatchCleanup() {
    if (readOnly || !waitingRuns.length) return;
    const inspection = { runs: waitingRuns };
    setCleanupInspection(inspection);
    try {
      const safety = await feed.inspectRunWorktrees(waitingRuns.map((run) => run.id));
      setCleanupInspection((current) => current === inspection ? { ...inspection, safety } : current);
    } catch (cause) {
      const error = `工作树检查失败：${String(cause)}`;
      setCleanupInspection((current) => current === inspection ? { ...inspection, error } : current);
    }
  }
  const archivedExpanded = archivedOpen || (query.trim().length > 0 && board.archived.length > 0);

  const railContent = (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space.sm, gap: space.md }}>
      {board.columns.map((col) => {
        if (col.runs.length === 0) return null;
        const collapsed = collapsedCols[col.key] ?? (col.key === "done" && (board.columns[0].runs.length > 0 || board.columns[1].runs.length > 0));
        return (
          <View key={col.key} style={{ gap: space.xs }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: space.xs }}>
              <Pressable
                accessibilityRole="button"
                onPress={() => setCollapsedCols((prev) => ({ ...prev, [col.key]: !collapsed }))}
                style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flex: 1, minWidth: 0 }}
              >
                <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} size={13} color={t.muted} />
                <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>{col.title}</Text>
              </Pressable>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                {(col.key === "done" && doneRunIds.length > 0) || (col.key === "attention" && waitingRuns.length > 0) ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={col.key === "attention" ? "批量清理" : "全部归档已完成任务"}
                    disabled={readOnly}
                    onPress={col.key === "attention" ? openBatchCleanup : () => void handleArchiveRuns(doneRunIds, true)}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 3,
                      paddingHorizontal: 6,
                      paddingVertical: 2,
                      borderRadius: radius.small,
                      backgroundColor: pressed ? t.surface2 : "transparent",
                      opacity: readOnly ? 0.45 : 1,
                    })}
                  >
                    <Icon name="Archive" size={11} color={t.muted} />
                    <Text style={{ color: t.muted, fontSize: 11, fontWeight: "500" }}>{col.key === "attention" ? "批量清理" : "全部归档"}</Text>
                  </Pressable>
                ) : null}
                <Text style={{ color: t.muted, fontSize: 11, fontVariant: ["tabular-nums"] }}>{col.runs.length}</Text>
              </View>
            </View>
            {!collapsed ? (
              <View
                style={{
                  backgroundColor: t.surface1,
                  borderWidth: stroke.thin,
                  borderColor: t.border,
                  borderRadius: 10,
                  overflow: "hidden",
                }}
              >
                {col.runs.map((run, idx) => {
                  const runSessions = sessionsByRunId.get(run.id) ?? [];
                  const isRunSelected = effectiveSelectedRunId === run.id;
                  const isExpanded =
                    expandedRunIds[run.id] ?? (isRunSelected || run.status === "running");
                  return (
                    <KanbanTaskCard
                      key={run.id}
                      theme={theme}
                      run={run}
                      selected={isRunSelected}
                      selectedSessionAgentId={isRunSelected ? effectiveSelectedSessionAgentId : null}
                      sessions={runSessions}
                      showSessionTree
                      expanded={isExpanded}
                      first={idx === 0}
                      onSelect={() => handleSelect(run.id)}
                      onSelectSession={(agentId) => handleSelectSession(run.id, agentId)}
                      onToggleExpand={() =>
                        setExpandedRunIds((prev) => ({ ...prev, [run.id]: !isExpanded }))
                      }
                      onOpenChat={() => openRunChat(run)}
                      archiveAction={
                        col.key === "done"
                          ? {
                              label: "归档",
                              icon: "Archive",
                              disabled: readOnly || feed.isRunBusy(run.id),
                              onPress: () => void handleArchiveRuns([run.id], true),
                            }
                          : undefined
                      }
                    />
                  );
                })}
              </View>
            ) : null}
          </View>
        );
      })}

      {board.archived.length > 0 ? (
        <View style={{ gap: space.xs }}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: archivedExpanded }}
            onPress={() => setArchivedOpen((v) => !v)}
            style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: space.xs }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
              <Icon name={archivedExpanded ? "ChevronDown" : "ChevronRight"} size={13} color={t.muted} />
              <Icon name="Archive" size={12} color={t.muted} />
              <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>
                已归档
              </Text>
            </View>
            <Text style={{ color: t.muted, fontSize: 11, fontVariant: ["tabular-nums"] }}>{board.archived.length}</Text>
          </Pressable>
          {archivedExpanded ? (
            <View
              style={{
                backgroundColor: t.surface1,
                borderWidth: stroke.thin,
                borderColor: t.border,
                borderRadius: 10,
                overflow: "hidden",
                opacity: 0.88,
              }}
            >
              {board.archived.map((run, idx) => {
                const runSessions = sessionsByRunId.get(run.id) ?? [];
                const isRunSelected = effectiveSelectedRunId === run.id;
                const isExpanded = expandedRunIds[run.id] ?? isRunSelected;
                return (
                  <KanbanTaskCard
                    key={run.id}
                    theme={theme}
                    run={run}
                    selected={isRunSelected}
                    selectedSessionAgentId={isRunSelected ? effectiveSelectedSessionAgentId : null}
                    sessions={runSessions}
                    showSessionTree
                    expanded={isExpanded}
                    first={idx === 0}
                    onSelect={() => handleSelect(run.id)}
                    onSelectSession={(agentId) => handleSelectSession(run.id, agentId)}
                    onToggleExpand={() =>
                      setExpandedRunIds((prev) => ({ ...prev, [run.id]: !isExpanded }))
                    }
                    archiveAction={{
                      label: "恢复",
                      icon: "RotateCcw",
                      disabled: readOnly || feed.isRunBusy(run.id),
                      onPress: () => void handleArchiveRuns([run.id], false),
                    }}
                  />
                );
              })}
            </View>
          ) : null}
        </View>
      ) : null}

    </ScrollView>
  );

  const detailContent = selectedRun ? (
    <SelectedRunBenchPane
      props={props}
      run={selectedRun}
      sessions={selectedRunSessions}
      selectedAgentId={effectiveSelectedSessionAgentId}
      readOnly={readOnly}
      onSelectOverview={() => handleSelect(selectedRun.id)}
      onSelectSession={(agentId) => handleSelectSession(selectedRun.id, agentId)}
    />
  ) : (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: space.xl, gap: space.md }}>
      <Icon name="Factory" size={28} color={t.muted} />
      <Text style={{ color: t.foreground, fontSize: font.title, fontWeight: "700" }}>还没有进行中的任务</Text>
      <MonoNewButton
        theme={theme}
        label="新建任务"
        disabled={readOnly}
        onPress={() => setStartOpen(true)}
      />
    </View>
  );

  const toolbarSummary = [
    board.columns[0].runs.length > 0 ? `进行中 ${board.columns[0].runs.length}` : null,
    board.columns[1].runs.length > 0 ? `待处理 ${board.columns[1].runs.length}` : null,
    board.columns[2].runs.length > 0 ? `已完成 ${board.columns[2].runs.length}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <View onLayout={handleLayout} style={{ flex: 1, backgroundColor: t.surface0 }}>
      <View
        style={{
          minHeight: 52,
          paddingHorizontal: space.lg,
          paddingVertical: space.sm,
          borderBottomWidth: stroke.thin,
          borderBottomColor: t.border,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: space.md,
          flexWrap: layout.compact ? "wrap" : "nowrap",
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.md, flexShrink: 0 }}>
          {!dualPane && narrowDetailOpen ? (
            <Button
              theme={theme}
              size="sm"
              variant="ghost"
              icon="ChevronLeft"
              label="任务列表"
              onPress={() => setNarrowDetailOpen(false)}
            />
          ) : null}
          {canShowBoard ? (
            <ViewModeToggle theme={theme} value={viewMode} onChange={setViewMode} />
          ) : null}
          {toolbarSummary ? (
            <Text style={{ color: t.muted, fontSize: font.small, fontVariant: ["tabular-nums"] }}>
              {toolbarSummary}
            </Text>
          ) : null}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexShrink: 1, minWidth: 0 }}>
          <View style={{ width: layout.compact ? 140 : 200, minWidth: 100, flexShrink: 1 }}>
            <SearchField
              theme={theme}
              value={query}
              onChangeText={setQuery}
              placeholder="搜索任务…"
              accessibilityLabel="搜索任务"
            />
          </View>
          <MonoNewButton
            theme={theme}
            label="新建任务"
            disabled={readOnly}
            onPress={() => setStartOpen(true)}
          />
          <Button
            theme={theme}
            size="sm"
            variant="ghost"
            icon="Settings"
            label=""
            accessibilityLabel="设置"
            onPress={() => setSettingsOpen(true)}
          />
        </View>
      </View>

      {feed.error ? (
        <View style={{ paddingHorizontal: space.lg, paddingTop: space.sm }}>
          <Notice theme={theme} tone="warning" message={`连接异常：${feed.error}`}>
            <Button theme={theme} size="sm" icon="RefreshCw" label="重试" onPress={() => void feed.refresh()} />
          </Notice>
        </View>
      ) : null}

      {feed.actionError ? (
        <View style={{ paddingHorizontal: space.lg, paddingTop: space.sm }}>
          <Notice theme={theme} tone="danger" message={feed.actionError}>
            <Button theme={theme} size="sm" variant="ghost" label="关闭" onPress={feed.clearActionError} />
          </Notice>
        </View>
      ) : null}

      {canShowBoard && viewMode === "board" ? (
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{
            padding: space.lg,
            gap: space.lg,
            maxWidth: BOARD_MAX_WIDTH,
            width: "100%",
            alignSelf: "center",
          }}
        >
          {board.totalCount === 0 && board.archived.length === 0 ? (
            <View style={{ alignItems: "center", justifyContent: "center", paddingVertical: space.xxl, gap: space.md }}>
              <Icon name="Factory" size={28} color={t.muted} />
              <Text style={{ color: t.foreground, fontSize: font.title, fontWeight: "700" }}>
                还没有任务
              </Text>
              <MonoNewButton
                theme={theme}
                label="新建任务"
                disabled={readOnly}
                onPress={() => setStartOpen(true)}
              />
            </View>
          ) : (
            <View style={{ flexDirection: "row", alignItems: "stretch", gap: space.md }}>
              {board.columns.map((col) => (
                <KanbanColumnView
                  key={col.key}
                  theme={theme}
                  column={col}
                  readOnly={readOnly}
                  onSelect={handleSelect}
                  onOpenChat={openRunChat}
                  onArchiveRun={col.key === "done" ? (runId) => void handleArchiveRuns([runId], true) : undefined}
                  onBatchCleanup={col.key === "attention" && waitingRuns.length > 0 ? openBatchCleanup : undefined}
                  onArchiveAll={col.key === "done" && doneRunIds.length > 0 ? () => void handleArchiveRuns(doneRunIds, true) : undefined}
                />
              ))}
            </View>
          )}

          {board.archived.length > 0 ? (
            <View style={{ gap: space.xs, paddingTop: space.sm }}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: archivedExpanded }}
                onPress={() => setArchivedOpen((v) => !v)}
                style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}
              >
                <Icon name={archivedExpanded ? "ChevronDown" : "ChevronRight"} size={13} color={t.muted} />
                <Icon name="Archive" size={12} color={t.muted} />
                <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>
                  已归档（{board.archived.length}）
                </Text>
              </Pressable>
              {archivedExpanded ? (
                <View
                  style={{
                    backgroundColor: t.surface1,
                    borderWidth: stroke.thin,
                    borderColor: t.border,
                    borderRadius: radius.large,
                    overflow: "hidden",
                    opacity: 0.9,
                  }}
                >
                  {board.archived.map((run, idx) => (
                    <KanbanTaskCard
                      key={run.id}
                      theme={theme}
                      run={run}
                      selected={false}
                      first={idx === 0}
                      onSelect={() => handleSelect(run.id)}
                      archiveAction={{
                        label: "恢复",
                        icon: "RotateCcw",
                        disabled: readOnly || feed.isRunBusy(run.id),
                        onPress: () => void handleArchiveRuns([run.id], false),
                      }}
                    />
                  ))}
                </View>
              ) : null}
            </View>
          ) : null}

        </ScrollView>
      ) : dualPane ? (
        <View style={{ flex: 1, flexDirection: "row", minHeight: 0 }}>
          <View
            style={{
              width: RAIL_WIDTH,
              borderRightWidth: stroke.thin,
              borderRightColor: t.border,
              minHeight: 0,
            }}
          >
            {railContent}
          </View>
          <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>{detailContent}</View>
        </View>
      ) : narrowDetailOpen && selectedRun ? (
        <View style={{ flex: 1, minHeight: 0 }}>{detailContent}</View>
      ) : (
        <View style={{ flex: 1, minHeight: 0 }}>{railContent}</View>
      )}

      {cleanupInspection ? <BatchCleanupDialog theme={theme} feed={feed} inspection={cleanupInspection}
        readOnly={readOnly} onClose={() => setCleanupInspection(null)} /> : null}

      <FactoryStartModal
        theme={theme}
        hostId={host.id}
        open={startOpen}
        readOnly={readOnly}
        onOpenChange={setStartOpen}
        onStarted={(run) => {
          setSelectedId(run.id);
          setViewMode("split");
          setNarrowDetailOpen(true);
        }}
      />

      <Modal open={settingsOpen} onOpenChange={setSettingsOpen} title="软件工厂设置">
        <Modal.Content scrollable={false}>
          {settingsOpen ? <FactorySettingsScreen theme={theme} layout={layout} host={host} /> : null}
        </Modal.Content>
      </Modal>
    </View>
  );
}
