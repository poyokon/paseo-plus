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
  FACTORY_V2_SCREEN_ID,
  type FactoryLegacyRunSummary,
  type FactoryRunV2,
} from "../../shared/factory-v2";
import { Button, Card, Notice, SearchField, StatusDot, row } from "../ui/primitives";
import { alphaHex, createUiTokens, font, radius, space, stroke } from "../ui/tokens";
import { FactoryV2ArtifactBench } from "./artifact-bench";
import {
  buildArtifactStatsV2,
  buildKanbanColumnsV2,
  buildRunProgressV2,
  buildRunSessionsV2,
  formatCompactTimeV2,
  legacySelectionId,
  primaryConversationAgentId,
  resolveWorkbenchSelectionV2,
  runTitleV2,
  safeUrlV2,
  sessionSelectionId,
  summarizeSidebarIndicatorsV2,
  type KanbanColumnKeyV2,
  type KanbanColumnV2,
  type RunSessionItemV2,
} from "./model";
import {
  CompactProgressBar,
  FactoryV2SessionDetailView,
  useLiveSessionV2,
} from "./session-detail";
import { FactoryV2SettingsScreen } from "./settings";
import { FactoryV2StartModal } from "./start-modal";
import { openFactoryV2Panel, useFactoryV2Feed } from "./store";

const DUAL_PANE_MIN_WIDTH = 840;
const KANBAN_BOARD_MIN_WIDTH = 920;
const RAIL_WIDTH = 320;
const BOARD_MAX_WIDTH = 1360;

export function isDualPaneWorkbench(compact: boolean, width: number): boolean {
  return !compact && Number.isFinite(width) && width >= DUAL_PANE_MIN_WIDTH;
}

export function FactoryV2SidebarItem({
  theme,
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  const feed = useFactoryV2Feed();
  const t = createUiTokens(theme);
  const summary = summarizeSidebarIndicatorsV2(feed.runs);
  return (
    <SidebarRow
      icon="Factory"
      label="软件工厂"
      active={currentScreen?.screenId === FACTORY_V2_SCREEN_ID}
      onPress={() => openScreen({ screenId: FACTORY_V2_SCREEN_ID })}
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
  session: RunSessionItemV2;
  selected: boolean;
  onSelect(): void;
}) {
  const t = createUiTokens(theme);
  const sessionItem = useLiveSessionV2(baseSession);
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
          {formatCompactTimeV2(sessionItem.updatedAt)}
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
  run: FactoryRunV2;
  selected: boolean;
  selectedSessionAgentId?: string | null;
  sessions?: readonly RunSessionItemV2[];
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
  const stats = buildArtifactStatsV2(run);
  const progress = buildRunProgressV2(run);
  const projectLabel = run.projectName.trim().split("/").at(-1) || run.projectName.trim() || "项目";
  const timeLabel = formatCompactTimeV2(run.updatedAt);
  const metaLabel = [stats.teamPulse.roleLabel, projectLabel, timeLabel].filter(Boolean).join(" · ");
  const hasTreeChildren = showSessionTree && sessions.length > 0;
  const runHeaderSelected = selected && !selectedSessionAgentId;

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
            {runTitleV2(run)}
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
            {run.prNumber || run.delivery?.prNumber ? (
              <Text style={{ color: run.delivery?.merged ? t.success : t.foreground, fontSize: 11, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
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
                    openFactoryV2Panel(workspaceLayout, run.id);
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

function LegacyRow({
  theme,
  item,
  selected,
  onSelect,
}: {
  theme: PluginTheme;
  item: FactoryLegacyRunSummary;
  selected: boolean;
  onSelect(): void;
}) {
  const t = createUiTokens(theme);
  const timeLabel = formatCompactTimeV2(item.updatedAt);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onSelect}
      style={({ pressed }) => ({
        paddingHorizontal: space.md,
        paddingVertical: space.sm,
        borderRadius: radius.medium,
        borderWidth: stroke.thin,
        borderColor: selected ? t.border : "transparent",
        backgroundColor: selected ? t.surface2 : pressed ? t.surface2 : "transparent",
        gap: 2,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.xs }}>
        <Text numberOfLines={1} style={{ color: t.foreground, fontSize: font.small, fontWeight: selected ? "600" : "400", flex: 1 }}>
          {item.title.trim() || item.id.slice(0, 8)}
        </Text>
        {timeLabel ? <Text style={{ color: t.muted, fontSize: 11 }}>{timeLabel}</Text> : null}
      </View>
      <Text numberOfLines={1} style={{ color: t.muted, fontSize: 11 }}>
        {item.projectName || "历史项目"} · 只读
      </Text>
    </Pressable>
  );
}

function LegacyDetailPane({
  theme,
  item,
}: {
  theme: PluginTheme;
  item: FactoryLegacyRunSummary;
}) {
  const t = createUiTokens(theme);
  const toast = useToast();
  const prUrl = safeUrlV2(item.prUrl);

  async function openPr() {
    if (!prUrl) return;
    try {
      await openExternalUrl(prUrl);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "无法打开 PR");
    }
  }

  return (
    <ScrollView
      style={{ flex: 1 }}
      contentContainerStyle={{
        padding: space.lg,
        gap: space.md,
        maxWidth: 760,
        width: "100%",
        alignSelf: "center",
      }}
    >
      <View style={{ gap: 4 }}>
        <Text style={{ color: t.muted, fontSize: 11 }}>
          只读归档记录 · {item.projectName || "历史项目"} · {item.status}
        </Text>
        <Text style={{ color: t.foreground, fontSize: font.heading, fontWeight: "700" }}>
          {item.title.trim() || item.id}
        </Text>
      </View>

      <Card theme={theme} style={{ borderWidth: stroke.thin, borderColor: t.border }}>
        <Text selectable style={{ color: t.foreground, fontSize: font.body, lineHeight: 21 }}>
          {item.summary?.trim() || "无摘要"}
        </Text>
        {prUrl ? (
          <View style={row}>
            <Button theme={theme} size="sm" variant="secondary" icon="ExternalLink" label="打开 PR" onPress={() => void openPr()} />
          </View>
        ) : null}
      </Card>
    </ScrollView>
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
  run: FactoryRunV2;
  sessions: readonly RunSessionItemV2[];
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
      openFactoryV2Panel(workspaceLayout, run.id);
    } catch {
    }
    if (navigation) {
      navigation.openAgent({ agentId, serverId: host.id });
      return;
    }
    try {
      workspaceLayout.open(
        { panelId: "paseo/agent", params: { agentId } },
        { placement: { type: "beside" } },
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
        <FactoryV2SessionDetailView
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
        <FactoryV2ArtifactBench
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

function KanbanColumnView({
  theme,
  column,
  onSelect,
  onOpenChat,
  onArchiveRun,
  onArchiveAll,
  readOnly = false,
}: {
  theme: PluginTheme;
  column: KanbanColumnV2;
  onSelect(id: string): void;
  onOpenChat(run: FactoryRunV2): void;
  onArchiveRun?: (runId: string) => void;
  onArchiveAll?: () => void;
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
          {column.key === "done" && column.runs.length > 0 && onArchiveAll ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="全部归档已完成任务"
              disabled={readOnly}
              onPress={onArchiveAll}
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
              <Text style={{ color: t.muted, fontSize: 11, fontWeight: "500" }}>全部归档</Text>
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

export function FactoryV2OverviewScreen(props: PluginScreenProps) {
  const { theme, layout, host, params, navigation } = props;
  const t = createUiTokens(theme);
  const feed = useFactoryV2Feed();

  const [containerWidth, setContainerWidth] = useState(0);
  const [query, setQuery] = useState("");
  const [lastParamRunId, setLastParamRunId] = useState<string | undefined>(params.runId);
  const [selectedId, setSelectedId] = useState<string | null>(params.runId ?? null);
  const [viewMode, setViewMode] = useState<"split" | "board">("split");
  const [narrowDetailOpen, setNarrowDetailOpen] = useState(Boolean(params.runId));
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [legacyOpen, setLegacyOpen] = useState(false);
  const [collapsedCols, setCollapsedCols] = useState<Partial<Record<KanbanColumnKeyV2, boolean>>>({});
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
    () => buildKanbanColumnsV2(feed.runs, feed.legacyRuns, query),
    [feed.runs, feed.legacyRuns, query],
  );
  const fallbackQueue = useMemo(
    () => ({
      needsYou: board.columns[1].runs,
      active: board.columns[0].runs,
      completed: board.columns[2].runs,
      legacy: board.legacy,
    }),
    [board],
  );
  const selection = resolveWorkbenchSelectionV2(selectedId, feed.runs, fallbackQueue);
  const effectiveSelectedRunId =
    selection?.kind === "run" || selection?.kind === "session" ? selection.runId : null;
  const effectiveSelectedSessionAgentId =
    selection?.kind === "session" ? selection.agentId : null;
  const effectiveSelectedLegacyId =
    selection?.kind === "legacy" ? selection.legacyId : null;
  const effectiveSelectedId =
    selection?.kind === "session"
      ? sessionSelectionId(selection.runId, selection.agentId)
      : selection?.kind === "legacy"
        ? legacySelectionId(selection.legacyId)
        : selection?.kind === "run"
          ? selection.runId
          : null;
  const selectedRun = effectiveSelectedRunId
    ? feed.runs.find((item) => item.id === effectiveSelectedRunId) ?? null
    : null;
  const selectedLegacy = effectiveSelectedLegacyId
    ? feed.legacyRuns.find((item) => item.id === effectiveSelectedLegacyId) ?? null
    : null;
  const sessionsByRunId = useMemo(() => {
    const map = new Map<string, RunSessionItemV2[]>();
    for (const run of feed.runs) {
      map.set(run.id, buildRunSessionsV2(run, feed.profiles, feed.slotBindings));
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

  function openRunChat(run: FactoryRunV2) {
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
                {col.key === "done" && doneRunIds.length > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="全部归档已完成任务"
                    disabled={readOnly}
                    onPress={() => void handleArchiveRuns(doneRunIds, true)}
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
                    <Text style={{ color: t.muted, fontSize: 11, fontWeight: "500" }}>全部归档</Text>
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

      {board.legacy.length > 0 ? (
        <View style={{ gap: space.xs }}>
          <Pressable
            accessibilityRole="button"
            onPress={() => setLegacyOpen((v) => !v)}
            style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: space.xs }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
              <Icon name={legacyOpen ? "ChevronDown" : "ChevronRight"} size={13} color={t.muted} />
              <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>
                历史记录 (v1 只读)
              </Text>
            </View>
            <Text style={{ color: t.muted, fontSize: 11 }}>{board.legacy.length}</Text>
          </Pressable>
          {legacyOpen
            ? board.legacy.map((item) => {
                const id = legacySelectionId(item.id);
                return (
                  <LegacyRow
                    key={item.id}
                    theme={theme}
                    item={item}
                    selected={effectiveSelectedId === id}
                    onSelect={() => handleSelect(id)}
                  />
                );
              })
            : null}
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
  ) : selectedLegacy ? (
    <LegacyDetailPane theme={theme} item={selectedLegacy} />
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
          {board.totalCount === 0 && board.archived.length === 0 && board.legacy.length === 0 ? (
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
                  onArchiveAll={col.key === "done" ? () => void handleArchiveRuns(doneRunIds, true) : undefined}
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

          {board.legacy.length > 0 ? (
            <View style={{ gap: space.xs, paddingTop: space.sm }}>
              <Pressable
                accessibilityRole="button"
                onPress={() => setLegacyOpen((v) => !v)}
                style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}
              >
                <Icon name={legacyOpen ? "ChevronDown" : "ChevronRight"} size={13} color={t.muted} />
                <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>
                  历史记录 (v1 只读 · {board.legacy.length})
                </Text>
              </Pressable>
              {legacyOpen ? (
                <View style={{ gap: space.xs }}>
                  {board.legacy.map((item) => {
                    const id = legacySelectionId(item.id);
                    return (
                      <LegacyRow
                        key={item.id}
                        theme={theme}
                        item={item}
                        selected={effectiveSelectedId === id}
                        onSelect={() => handleSelect(id)}
                      />
                    );
                  })}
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
      ) : narrowDetailOpen && (selectedRun || selectedLegacy) ? (
        <View style={{ flex: 1, minHeight: 0 }}>{detailContent}</View>
      ) : (
        <View style={{ flex: 1, minHeight: 0 }}>{railContent}</View>
      )}

      <FactoryV2StartModal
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
          {settingsOpen ? <FactoryV2SettingsScreen theme={theme} layout={layout} host={host} /> : null}
        </Modal.Content>
      </Modal>
    </View>
  );
}
