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
import { createUiTokens, font, radius, space, stroke } from "../ui/tokens";
import { FactoryV2ArtifactBench } from "./artifact-bench";
import {
  buildArtifactStatsV2,
  buildKanbanColumnsV2,
  formatCompactTimeV2,
  legacySelectionId,
  parseLegacySelectionId,
  primaryConversationAgentId,
  resolveSelectedRunId,
  runTitleV2,
  safeUrlV2,
  summarizeSidebarIndicatorsV2,
  type KanbanColumnKeyV2,
  type KanbanColumnV2,
} from "./model";
import { FactoryV2SettingsScreen } from "./settings";
import { FactoryV2StartModal } from "./start-modal";
import { openFactoryV2Panel, useFactoryV2Feed } from "./store";

const DUAL_PANE_MIN_WIDTH = 840;
const KANBAN_BOARD_MIN_WIDTH = 920;
const RAIL_WIDTH = 300;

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

function KanbanTaskCard({
  theme,
  run,
  selected,
  onSelect,
  onOpenChat,
}: {
  theme: PluginTheme;
  run: FactoryRunV2;
  selected: boolean;
  onSelect(): void;
  onOpenChat?: () => void;
}) {
  const t = createUiTokens(theme);
  const workspaceLayout = useWorkspaceLayout(run.workspaceId);
  const stats = buildArtifactStatsV2(run);
  const projectLabel = run.projectName.trim().split("/").at(-1) || run.projectName.trim() || "项目";
  const timeLabel = formatCompactTimeV2(run.updatedAt);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onSelect}
      style={({ pressed }) => ({
        backgroundColor: selected ? t.surface2 : pressed ? t.surface2 : t.surface1,
        borderWidth: stroke.thin,
        borderColor: selected ? t.foreground : t.border,
        borderRadius: radius.medium,
        paddingHorizontal: space.md,
        paddingVertical: space.sm,
        gap: 6,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.xs }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flex: 1, minWidth: 0 }}>
          <StatusDot theme={theme} tone={stats.teamPulse.dotTone} size={6} />
          <Text
            numberOfLines={1}
            style={{
              color: t.foreground,
              fontSize: font.body,
              fontWeight: selected ? "700" : "600",
              flexShrink: 1,
            }}
          >
            {runTitleV2(run)}
          </Text>
        </View>
        {timeLabel ? (
          <Text style={{ color: t.muted, fontSize: 11, flexShrink: 0, fontVariant: ["tabular-nums"] }}>
            {timeLabel}
          </Text>
        ) : null}
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm }}>
        <Text style={{ color: t.muted, fontSize: 11, fontWeight: "600" }}>
          {stats.teamPulse.roleLabel}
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
          <Text style={{ color: t.accent, fontSize: 11, fontWeight: "600" }}>● 预览</Text>
        ) : null}
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.xs }}>
        <Text numberOfLines={1} style={{ color: t.muted, fontSize: 11, flexShrink: 1 }}>
          {projectLabel}
        </Text>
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
              gap: 3,
              paddingHorizontal: 6,
              paddingVertical: 2,
              borderRadius: radius.small,
              backgroundColor: pressed ? t.surface0 : "transparent",
            })}
          >
            <Icon name="MessageSquare" size={12} color={t.muted} />
            <Text style={{ color: t.muted, fontSize: 11, fontWeight: "600" }}>对话</Text>
          </Pressable>
        ) : null}
      </View>
    </Pressable>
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
  readOnly,
  onClose,
}: {
  props: PluginScreenProps;
  run: FactoryRunV2;
  readOnly: boolean;
  onClose?: () => void;
}) {
  const { theme, layout, host, navigation } = props;
  const t = createUiTokens(theme);
  const toast = useToast();
  const workspaceLayout = useWorkspaceLayout(run.workspaceId);
  const conversationAgentId = primaryConversationAgentId(run);

  function enterConversation() {
    try {
      openFactoryV2Panel(workspaceLayout, run.id);
    } catch {
      toast.show("正在跳转工作区", { variant: "default", durationMs: 1200 });
    }
    if (conversationAgentId && navigation) {
      navigation.openAgent({ agentId: conversationAgentId, serverId: host.id });
      return;
    }
    navigation?.openWorkspace({ workspaceId: run.workspaceId, serverId: host.id });
  }

  function openAgent(agentId: string) {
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

  return (
    <ScrollView
      style={{ flex: 1 }}
      contentContainerStyle={{
        padding: layout.compact ? space.md : space.lg,
        gap: space.md,
        maxWidth: 820,
        width: "100%",
        alignSelf: "center",
      }}
    >
      <View style={{ ...row, justifyContent: "space-between" }}>
        <Text
          numberOfLines={1}
          style={{
            color: t.foreground,
            fontSize: font.heading,
            fontWeight: "700",
            flex: 1,
            minWidth: 0,
          }}
        >
          {runTitleV2(run)}
        </Text>
        <View style={row}>
          {navigation ? (
            <Button
              theme={theme}
              size="sm"
              variant="secondary"
              icon="MessageSquare"
              label="进入对话处理"
              onPress={enterConversation}
            />
          ) : null}
          {onClose ? (
            <Button
              theme={theme}
              size="sm"
              variant="ghost"
              icon="X"
              label=""
              accessibilityLabel="关闭详情"
              onPress={onClose}
            />
          ) : null}
        </View>
      </View>

      <FactoryV2ArtifactBench
        key={run.id}
        theme={theme}
        run={run}
        readOnly={readOnly}
        onOpenAgent={openAgent}
      />
    </ScrollView>
  );
}

function KanbanColumnView({
  theme,
  column,
  selectedId,
  onSelect,
  onOpenChat,
}: {
  theme: PluginTheme;
  column: KanbanColumnV2;
  selectedId: string | null;
  onSelect(id: string): void;
  onOpenChat(run: FactoryRunV2): void;
}) {
  const t = createUiTokens(theme);
  return (
    <View
      style={{
        flex: 1,
        minWidth: 240,
        backgroundColor: t.surface0,
        borderWidth: stroke.thin,
        borderColor: t.border,
        borderRadius: radius.large,
        padding: space.sm,
        gap: space.sm,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: space.xs,
          paddingVertical: 2,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
          <StatusDot theme={theme} tone={column.tone} size={6} />
          <Text style={{ color: t.foreground, fontSize: font.small, fontWeight: "700" }}>
            {column.title}
          </Text>
        </View>
        <Text style={{ color: t.muted, fontSize: 11, fontVariant: ["tabular-nums"] }}>
          {column.runs.length}
        </Text>
      </View>

      {column.runs.length === 0 ? (
        <Text style={{ color: t.muted, fontSize: 11, paddingHorizontal: space.xs, paddingVertical: space.sm }}>
          —
        </Text>
      ) : (
        <View style={{ gap: space.sm }}>
          {column.runs.map((run) => (
            <KanbanTaskCard
              key={run.id}
              theme={theme}
              run={run}
              selected={selectedId === run.id}
              onSelect={() => onSelect(run.id)}
              onOpenChat={() => onOpenChat(run)}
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
  const [viewMode, setViewMode] = useState<"board" | "split">(params.runId ? "split" : "board");
  const [narrowDetailOpen, setNarrowDetailOpen] = useState(Boolean(params.runId));
  const [legacyOpen, setLegacyOpen] = useState(false);
  const [collapsedCols, setCollapsedCols] = useState<Partial<Record<KanbanColumnKeyV2, boolean>>>({});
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
  const effectiveSelectedId = resolveSelectedRunId(selectedId, feed.runs, fallbackQueue);
  const legacyId = parseLegacySelectionId(effectiveSelectedId);
  const selectedRun =
    effectiveSelectedId && !legacyId
      ? feed.runs.find((item) => item.id === effectiveSelectedId) ?? null
      : null;
  const selectedLegacy = legacyId
    ? feed.legacyRuns.find((item) => item.id === legacyId) ?? null
    : null;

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

  function openRunChat(run: FactoryRunV2) {
    const agentId = primaryConversationAgentId(run);
    if (agentId && navigation) {
      navigation.openAgent({ agentId, serverId: host.id });
      return;
    }
    navigation?.openWorkspace({ workspaceId: run.workspaceId, serverId: host.id });
  }

  const railContent = (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space.sm, gap: space.md }}>
      {board.columns.map((col) => {
        if (col.runs.length === 0) return null;
        const collapsed = collapsedCols[col.key] ?? (col.key === "done" && (board.columns[0].runs.length > 0 || board.columns[1].runs.length > 0));
        return (
          <View key={col.key} style={{ gap: space.xs }}>
            <Pressable
              accessibilityRole="button"
              onPress={() => setCollapsedCols((prev) => ({ ...prev, [col.key]: !collapsed }))}
              style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: space.xs }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} size={13} color={t.muted} />
                <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>{col.title}</Text>
              </View>
              <Text style={{ color: t.muted, fontSize: 11 }}>{col.runs.length}</Text>
            </Pressable>
            {!collapsed
              ? col.runs.map((run) => (
                  <KanbanTaskCard
                    key={run.id}
                    theme={theme}
                    run={run}
                    selected={effectiveSelectedId === run.id}
                    onSelect={() => handleSelect(run.id)}
                    onOpenChat={() => openRunChat(run)}
                  />
                ))
              : null}
          </View>
        );
      })}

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
      readOnly={readOnly}
      onClose={canShowBoard ? () => setViewMode("board") : undefined}
    />
  ) : selectedLegacy ? (
    <LegacyDetailPane theme={theme} item={selectedLegacy} />
  ) : (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: space.xl, gap: space.md }}>
      <Icon name="Factory" size={26} color={t.muted} />
      <Text style={{ color: t.foreground, fontSize: font.title, fontWeight: "700" }}>软件工厂</Text>
      <Button
        theme={theme}
        variant="primary"
        icon="Plus"
        label="新建任务"
        disabled={readOnly}
        onPress={() => setStartOpen(true)}
      />
    </View>
  );

  return (
    <View onLayout={handleLayout} style={{ flex: 1, backgroundColor: t.surface0 }}>
      <View
        style={{
          minHeight: 48,
          paddingHorizontal: space.md,
          paddingVertical: space.xs,
          borderBottomWidth: stroke.thin,
          borderBottomColor: t.border,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: space.sm,
          flexWrap: layout.compact ? "wrap" : "nowrap",
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexShrink: 0 }}>
          {!dualPane && narrowDetailOpen ? (
            <Button
              theme={theme}
              size="sm"
              variant="ghost"
              icon="ChevronLeft"
              label="看板"
              onPress={() => setNarrowDetailOpen(false)}
            />
          ) : null}
          <Icon name="Factory" size={16} color={t.foreground} />
          <Text style={{ color: t.foreground, fontSize: font.title, fontWeight: "700" }}>
            软件工厂
          </Text>
        </View>

        <View style={{ flex: 1, maxWidth: 260, minWidth: 120 }}>
          <SearchField
            theme={theme}
            value={query}
            onChangeText={setQuery}
            placeholder="搜索…"
            accessibilityLabel="搜索任务"
          />
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 0 }}>
          {canShowBoard ? (
            <Button
              theme={theme}
              size="sm"
              variant="ghost"
              icon={viewMode === "board" ? "PanelRight" : "Columns3"}
              label={viewMode === "board" ? "成果台" : "三列看板"}
              onPress={() => setViewMode((m) => (m === "board" ? "split" : "board"))}
            />
          ) : null}
          <Button
            theme={theme}
            size="sm"
            variant="primary"
            icon="Plus"
            label="新建"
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
        <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}>
          <Notice theme={theme} tone="warning" message={`连接异常：${feed.error}`}>
            <Button theme={theme} size="sm" icon="RefreshCw" label="重试" onPress={() => void feed.refresh()} />
          </Notice>
        </View>
      ) : null}

      {feed.actionError ? (
        <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}>
          <Notice theme={theme} tone="danger" message={feed.actionError}>
            <Button theme={theme} size="sm" variant="ghost" label="关闭" onPress={feed.clearActionError} />
          </Notice>
        </View>
      ) : null}

      {canShowBoard && viewMode === "board" ? (
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space.md, gap: space.md }}>
          {board.totalCount === 0 && board.legacy.length === 0 ? (
            <View style={{ alignItems: "center", justifyContent: "center", paddingVertical: space.xxl, gap: space.md }}>
              <Icon name="Factory" size={28} color={t.muted} />
              <Text style={{ color: t.foreground, fontSize: font.title, fontWeight: "700" }}>
                还没有任务
              </Text>
              <Button
                theme={theme}
                variant="primary"
                icon="Plus"
                label="新建任务"
                disabled={readOnly}
                onPress={() => setStartOpen(true)}
              />
            </View>
          ) : (
            <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.md }}>
              {board.columns.map((col) => (
                <KanbanColumnView
                  key={col.key}
                  theme={theme}
                  column={col}
                  selectedId={effectiveSelectedId}
                  onSelect={handleSelect}
                  onOpenChat={openRunChat}
                />
              ))}
            </View>
          )}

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
        <View style={{ maxHeight: 540 }}>
          <FactoryV2SettingsScreen theme={theme} layout={layout} host={host} />
        </View>
      </Modal>
    </View>
  );
}
