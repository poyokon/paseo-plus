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
import { Badge, Button, Card, Notice, SearchField, StatusDot, row } from "../ui/primitives";
import { createUiTokens, font, radius, space, stroke } from "../ui/tokens";
import { FactoryV2Drawers } from "./drawers";
import { FactoryV2FocusCard, FactoryV2PhaseStepper } from "./focus-cards";
import {
  buildTriageQueue,
  formatCompactTimeV2,
  legacySelectionId,
  parseLegacySelectionId,
  resolveSelectedRunId,
  runStatusBadgeV2,
  runTitleV2,
  safeUrlV2,
  summarizeSidebarIndicatorsV2,
  type TriageGroupKey,
  type TriageQueue,
} from "./model";
import { FactoryV2SettingsScreen } from "./settings";
import { FactoryV2StartModal } from "./start-modal";
import { openFactoryV2Panel, useFactoryV2Feed } from "./store";

const DUAL_PANE_MIN_WIDTH = 840;
const TRIAGE_PANE_WIDTH = 300;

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

function TriageRunRow({
  theme,
  run,
  selected,
  onSelect,
}: {
  theme: PluginTheme;
  run: FactoryRunV2;
  selected: boolean;
  onSelect(): void;
}) {
  const t = createUiTokens(theme);
  const badge = runStatusBadgeV2(run);
  const projectLabel = run.projectName.trim() || run.workspaceName.trim() || "项目";
  const timeLabel = formatCompactTimeV2(run.updatedAt);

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
        borderColor: selected ? t.accent : "transparent",
        backgroundColor: selected ? t.accentSoft : pressed ? t.surface2 : "transparent",
        gap: space.xs,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.xs }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flex: 1, minWidth: 0 }}>
          <StatusDot theme={theme} tone={badge.tone} size={7} />
          <Text
            numberOfLines={1}
            style={{
              color: selected ? t.accent : t.foreground,
              fontSize: font.body,
              fontWeight: selected ? "700" : "600",
              flexShrink: 1,
            }}
          >
            {runTitleV2(run)}
          </Text>
        </View>
        {timeLabel ? (
          <Text style={{ color: t.muted, fontSize: 11, flexShrink: 0 }}>{timeLabel}</Text>
        ) : null}
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.xs }}>
        <Text numberOfLines={1} style={{ color: t.muted, fontSize: font.small, flexShrink: 1 }}>
          {projectLabel}
        </Text>
        <Badge theme={theme} label={badge.label} tone={badge.tone} />
      </View>
    </Pressable>
  );
}

function TriageLegacyRow({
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
        borderColor: selected ? t.accent : "transparent",
        backgroundColor: selected ? t.accentSoft : pressed ? t.surface2 : "transparent",
        gap: space.xs,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.xs }}>
        <Text
          numberOfLines={1}
          style={{
            color: selected ? t.accent : t.foreground,
            fontSize: font.body,
            fontWeight: selected ? "700" : "500",
            flexShrink: 1,
          }}
        >
          {item.title.trim() || item.id.slice(0, 8)}
        </Text>
        {timeLabel ? (
          <Text style={{ color: t.muted, fontSize: 11, flexShrink: 0 }}>{timeLabel}</Text>
        ) : null}
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.xs }}>
        <Text numberOfLines={1} style={{ color: t.muted, fontSize: font.small, flexShrink: 1 }}>
          {item.projectName || "历史项目"}
        </Text>
        <Badge theme={theme} label="v1 只读" tone="muted" />
      </View>
    </Pressable>
  );
}

function TriageGroupHeader({
  theme,
  title,
  count,
  collapsed,
  onToggle,
}: {
  theme: PluginTheme;
  title: string;
  count: number;
  collapsed: boolean;
  onToggle(): void;
}) {
  const t = createUiTokens(theme);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: !collapsed }}
      onPress={onToggle}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        paddingHorizontal: space.sm,
        paddingVertical: space.xs,
        borderRadius: radius.small,
        backgroundColor: pressed ? t.surface2 : "transparent",
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
        <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} size={14} color={t.muted} />
        <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "700" }}>{title}</Text>
      </View>
      <Text style={{ color: t.muted, fontSize: font.small }}>{count}</Text>
    </Pressable>
  );
}

function TriageQueuePane({
  theme,
  queue,
  selectedId,
  readOnly,
  collapsedOverrides,
  onToggleGroup,
  onSelectId,
  onClearSearch,
  onCreate,
}: {
  theme: PluginTheme;
  queue: TriageQueue;
  selectedId: string | null;
  readOnly: boolean;
  collapsedOverrides: Partial<Record<TriageGroupKey, boolean>>;
  onToggleGroup(key: TriageGroupKey, defaultCollapsed: boolean): void;
  onSelectId(id: string): void;
  onClearSearch(): void;
  onCreate(): void;
}) {
  const t = createUiTokens(theme);
  const totalVisible = queue.counts.matched + queue.counts.legacy;

  if (totalVisible === 0) {
    return (
      <View style={{ padding: space.lg, gap: space.sm }}>
        <Text style={{ color: t.muted, fontSize: font.body }}>
          {queue.query ? `没有匹配「${queue.query}」的任务。` : "暂无任务，点击下方按钮即可新建。"}
        </Text>
        {queue.query ? (
          <Button theme={theme} size="sm" label="清空搜索" onPress={onClearSearch} />
        ) : (
          <Button
            theme={theme}
            size="sm"
            variant="primary"
            icon="Plus"
            label="新建任务"
            disabled={readOnly}
            onPress={onCreate}
          />
        )}
      </View>
    );
  }

  const legacyCollapsed = collapsedOverrides.legacy ?? queue.legacyGroup.defaultCollapsed;

  return (
    <ScrollView
      style={{ flex: 1 }}
      contentContainerStyle={{ padding: space.sm, gap: space.md }}
    >
      {queue.groups.map((group) => {
        if (group.runs.length === 0) return null;
        const collapsed = collapsedOverrides[group.key] ?? group.defaultCollapsed;
        return (
          <View key={group.key} style={{ gap: space.xs }}>
            <TriageGroupHeader
              theme={theme}
              title={group.title}
              count={group.runs.length}
              collapsed={collapsed}
              onToggle={() => onToggleGroup(group.key, group.defaultCollapsed)}
            />
            {!collapsed
              ? group.runs.map((run) => (
                  <TriageRunRow
                    key={run.id}
                    theme={theme}
                    run={run}
                    selected={selectedId === run.id}
                    onSelect={() => onSelectId(run.id)}
                  />
                ))
              : null}
          </View>
        );
      })}

      {queue.legacyGroup.runs.length > 0 ? (
        <View style={{ gap: space.xs }}>
          <TriageGroupHeader
            theme={theme}
            title={queue.legacyGroup.title}
            count={queue.legacyGroup.runs.length}
            collapsed={legacyCollapsed}
            onToggle={() => onToggleGroup("legacy", queue.legacyGroup.defaultCollapsed)}
          />
          {!legacyCollapsed
            ? queue.legacyGroup.runs.map((item) => {
                const selection = legacySelectionId(item.id);
                return (
                  <TriageLegacyRow
                    key={item.id}
                    theme={theme}
                    item={item}
                    selected={selectedId === selection}
                    onSelect={() => onSelectId(selection)}
                  />
                );
              })
            : null}
        </View>
      ) : null}
    </ScrollView>
  );
}

function LegacyRunDetailPane({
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
      toast.error(error instanceof Error ? error.message : "无法打开 PR 链接");
    }
  }

  return (
    <ScrollView
      style={{ flex: 1 }}
      contentContainerStyle={{
        padding: space.lg,
        gap: space.md,
        maxWidth: 880,
        width: "100%",
        alignSelf: "center",
      }}
    >
      <View style={{ gap: space.xs }}>
        <View style={row}>
          <Badge theme={theme} label="历史任务 · v1 只读" icon="Archive" tone="muted" />
          <Badge theme={theme} label={item.status} tone="muted" />
          {item.currentStageId ? <Badge theme={theme} label={item.currentStageId} tone="muted" /> : null}
        </View>
        <Text style={{ color: t.foreground, fontSize: font.heading, fontWeight: "700" }}>
          {item.title.trim() || item.id}
        </Text>
        <Text style={{ color: t.muted, fontSize: font.small }}>
          {[
            item.projectName || "历史项目",
            item.updatedAt ? `更新于 ${new Date(item.updatedAt).toLocaleString()}` : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>
      </View>

      <Card theme={theme}>
        <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "700" }}>归档摘要</Text>
        <Text selectable style={{ color: t.foreground, fontSize: font.body, lineHeight: 22 }}>
          {item.summary?.trim() || "该 v1 历史记录无详细摘要。"}
        </Text>
        {prUrl ? (
          <View style={row}>
            <Button
              theme={theme}
              size="sm"
              variant="secondary"
              icon="ExternalLink"
              label="打开 PR"
              onPress={() => void openPr()}
            />
          </View>
        ) : null}
      </Card>

      <Notice
        theme={theme}
        tone="muted"
        message="这是软件工厂 v1 留存的只读归档记录，不会自动迁移或修改原数据文件；新任务请使用 v2 流水线创建。"
      />
    </ScrollView>
  );
}

function RunFocusWorkspace({
  props,
  run,
  readOnly,
}: {
  props: PluginScreenProps;
  run: FactoryRunV2;
  readOnly: boolean;
}) {
  const { theme, layout, host, navigation } = props;
  const t = createUiTokens(theme);
  const feed = useFactoryV2Feed();
  const toast = useToast();
  const workspaceLayout = useWorkspaceLayout(run.workspaceId);
  const busy = feed.isRunBusy(run.id);
  const statusBadge = runStatusBadgeV2(run);
  const canPause = run.status === "running" && run.phase !== "review";
  const canResume = run.status === "interrupted";

  function openWorkspace() {
    try {
      openFactoryV2Panel(workspaceLayout, run.id);
    } catch {
      toast.show("正在跳转到对应工作区", { variant: "info", durationMs: 1400 });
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
      toast.error("无法打开对应会话");
    }
  }

  async function togglePauseResume() {
    if (readOnly || busy) return;
    const action = canPause ? "pause" : "resume";
    try {
      await feed.controlRun({
        runId: run.id,
        expectedRevision: run.revision,
        action,
      });
      toast.show(action === "pause" ? "任务已暂停" : "已续跑任务", {
        variant: "default",
        durationMs: 1600,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "操作失败");
    }
  }

  return (
    <ScrollView
      style={{ flex: 1 }}
      contentContainerStyle={{
        padding: layout.compact ? space.md : space.lg,
        gap: space.md,
        maxWidth: 920,
        width: "100%",
        alignSelf: "center",
      }}
    >
      <View style={{ gap: space.xs }}>
        <View style={{ ...row, justifyContent: "space-between" }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flex: 1, minWidth: 0 }}>
            <Text
              numberOfLines={1}
              style={{
                color: t.foreground,
                fontSize: font.heading,
                fontWeight: "700",
                flexShrink: 1,
              }}
            >
              {runTitleV2(run)}
            </Text>
            <Badge theme={theme} label={statusBadge.label} tone={statusBadge.tone} />
          </View>
          <View style={row}>
            {canPause || canResume ? (
              <Button
                theme={theme}
                size="sm"
                variant="ghost"
                icon={canPause ? "Pause" : "Play"}
                label=""
                accessibilityLabel={canPause ? "暂停任务" : "继续任务"}
                disabled={readOnly || busy}
                onPress={() => void togglePauseResume()}
              />
            ) : null}
            {run.activeAgentId ? (
              <Button
                theme={theme}
                size="sm"
                variant="ghost"
                icon="MessageSquare"
                label=""
                accessibilityLabel="打开当前会话"
                onPress={() => openAgent(run.activeAgentId!)}
              />
            ) : null}
            {navigation ? (
              <Button
                theme={theme}
                size="sm"
                variant="ghost"
                icon="FolderOpen"
                label=""
                accessibilityLabel="打开隔离工作区"
                onPress={openWorkspace}
              />
            ) : null}
          </View>
        </View>

        <View style={row}>
          <Badge theme={theme} label={run.projectName || "项目"} icon="Folder" tone="muted" />
          <Badge theme={theme} label={run.branch} icon="GitBranch" tone="muted" />
          <Text style={{ color: t.muted, fontSize: font.small }}>
            更新于 {formatCompactTimeV2(run.updatedAt)}
          </Text>
        </View>
      </View>

      <FactoryV2PhaseStepper theme={theme} run={run} compact={layout.compact} />

      <FactoryV2FocusCard
        theme={theme}
        run={run}
        readOnly={readOnly}
        onOpenAgent={openAgent}
      />

      <FactoryV2Drawers key={run.id} theme={theme} run={run} />
    </ScrollView>
  );
}

function EmptyWorkbenchPane({
  theme,
  readOnly,
  onCreate,
}: {
  theme: PluginTheme;
  readOnly: boolean;
  onCreate(): void;
}) {
  const t = createUiTokens(theme);
  return (
    <View
      style={{
        flex: 1,
        alignItems: "center",
        justifyContent: "center",
        padding: space.xl,
        gap: space.md,
      }}
    >
      <Icon name="Factory" size={32} color={t.muted} />
      <Text style={{ color: t.foreground, fontSize: font.heading, fontWeight: "700" }}>
        软件工厂已就绪
      </Text>
      <Text style={{ color: t.muted, fontSize: font.body, textAlign: "center", maxWidth: 420, lineHeight: 21 }}>
        选择一个项目即可自动创建隔离 Git Worktree，经历「立项规划 → 开发自证 → 验收交付」三步完成开发。
      </Text>
      <Button
        theme={theme}
        variant="primary"
        icon="Plus"
        label="新建任务"
        disabled={readOnly}
        onPress={onCreate}
      />
    </View>
  );
}

export function FactoryV2OverviewScreen(props: PluginScreenProps) {
  const { theme, layout, host, params } = props;
  const t = createUiTokens(theme);
  const feed = useFactoryV2Feed();

  const [containerWidth, setContainerWidth] = useState(0);
  const [query, setQuery] = useState("");
  const [lastParamRunId, setLastParamRunId] = useState<string | undefined>(params.runId);
  const [selectedId, setSelectedId] = useState<string | null>(params.runId ?? null);
  const [narrowDetailOpen, setNarrowDetailOpen] = useState(Boolean(params.runId));
  const [collapsedOverrides, setCollapsedOverrides] = useState<Partial<Record<TriageGroupKey, boolean>>>({});
  const [startOpen, setStartOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  if (params.runId !== lastParamRunId) {
    setLastParamRunId(params.runId);
    if (params.runId) {
      setSelectedId(params.runId);
      setNarrowDetailOpen(true);
    }
  }

  const readOnly = feed.connectionState !== "connected" || Boolean(feed.error);
  const queue = useMemo(
    () => buildTriageQueue(feed.runs, feed.legacyRuns, query),
    [feed.runs, feed.legacyRuns, query],
  );
  const effectiveSelectedId = resolveSelectedRunId(selectedId, feed.runs, queue);
  const legacyId = parseLegacySelectionId(effectiveSelectedId);
  const selectedRun =
    effectiveSelectedId && !legacyId
      ? feed.runs.find((item) => item.id === effectiveSelectedId) ?? null
      : null;
  const selectedLegacy = legacyId
    ? feed.legacyRuns.find((item) => item.id === legacyId) ?? null
    : null;

  const dualPane = isDualPaneWorkbench(layout.compact, containerWidth);

  function handleLayout(event: LayoutChangeEvent) {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    if (nextWidth > 0 && nextWidth !== containerWidth) {
      setContainerWidth(nextWidth);
    }
  }

  function handleSelectId(id: string) {
    setSelectedId(id);
    if (!dualPane) {
      setNarrowDetailOpen(true);
    }
  }

  function handleToggleGroup(key: TriageGroupKey, defaultCollapsed: boolean) {
    setCollapsedOverrides((current) => ({
      ...current,
      [key]: !(current[key] ?? defaultCollapsed),
    }));
  }

  const detailContent = selectedRun ? (
    <RunFocusWorkspace key={selectedRun.id} props={props} run={selectedRun} readOnly={readOnly} />
  ) : selectedLegacy ? (
    <LegacyRunDetailPane key={selectedLegacy.id} theme={theme} item={selectedLegacy} />
  ) : (
    <EmptyWorkbenchPane theme={theme} readOnly={readOnly} onCreate={() => setStartOpen(true)} />
  );

  return (
    <View
      onLayout={handleLayout}
      style={{ flex: 1, backgroundColor: t.surface0 }}
    >
      <View
        style={{
          minHeight: 48,
          paddingHorizontal: space.md,
          paddingVertical: space.xs,
          borderBottomWidth: stroke.thin,
          borderBottomColor: t.border,
          backgroundColor: t.surface1,
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: space.sm,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Icon name="Factory" size={18} color={t.accent} />
          <Text style={{ color: t.foreground, fontSize: font.title, fontWeight: "700" }}>
            软件工厂
          </Text>
          {queue.counts.needsYou > 0 ? (
            <Badge theme={theme} label={`${queue.counts.needsYou} 待确认`} tone="warning" />
          ) : null}
        </View>

        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            flex: dualPane ? undefined : 1,
            minWidth: dualPane ? 340 : 200,
            justifyContent: "flex-end",
          }}
        >
          <View style={{ flex: 1, maxWidth: 260, minWidth: 140 }}>
            <SearchField
              theme={theme}
              value={query}
              onChangeText={setQuery}
              placeholder="搜索任务或项目…"
            />
          </View>
          <Button
            theme={theme}
            size="sm"
            variant="primary"
            icon="Plus"
            label="新建任务"
            disabled={readOnly}
            onPress={() => setStartOpen(true)}
          />
          <Button
            theme={theme}
            size="sm"
            variant="ghost"
            icon="Settings"
            label={dualPane ? "设置" : ""}
            accessibilityLabel="软件工厂设置"
            onPress={() => setSettingsOpen(true)}
          />
        </View>
      </View>

      {feed.error ? (
        <View style={{ padding: space.sm, borderBottomWidth: stroke.thin, borderBottomColor: t.border }}>
          <Notice theme={theme} tone="warning" message={`连接状态异常：${feed.error}`}>
            <Button theme={theme} size="sm" icon="RefreshCw" label="立即刷新" onPress={() => void feed.refresh()} />
          </Notice>
        </View>
      ) : null}

      {feed.actionError ? (
        <View style={{ padding: space.sm, borderBottomWidth: stroke.thin, borderBottomColor: t.border }}>
          <Notice theme={theme} tone="danger" message={feed.actionError}>
            <Button theme={theme} size="sm" variant="ghost" label="关闭" onPress={feed.clearActionError} />
          </Notice>
        </View>
      ) : null}

      {!feed.snapshot && !feed.error ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: space.xl }}>
          <Text style={{ color: t.muted, fontSize: font.body }}>正在连接主机，加载软件工厂数据…</Text>
        </View>
      ) : dualPane ? (
        <View style={{ flex: 1, flexDirection: "row", minHeight: 0 }}>
          <View
            style={{
              width: TRIAGE_PANE_WIDTH,
              borderRightWidth: stroke.thin,
              borderRightColor: t.border,
              backgroundColor: t.surface1,
              minHeight: 0,
            }}
          >
            <TriageQueuePane
              theme={theme}
              queue={queue}
              selectedId={effectiveSelectedId}
              readOnly={readOnly}
              collapsedOverrides={collapsedOverrides}
              onToggleGroup={handleToggleGroup}
              onSelectId={handleSelectId}
              onClearSearch={() => setQuery("")}
              onCreate={() => setStartOpen(true)}
            />
          </View>
          <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>{detailContent}</View>
        </View>
      ) : narrowDetailOpen && (selectedRun || selectedLegacy) ? (
        <View style={{ flex: 1, minHeight: 0 }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              paddingHorizontal: space.md,
              paddingVertical: space.xs,
              borderBottomWidth: stroke.thin,
              borderBottomColor: t.border,
              backgroundColor: t.surface1,
            }}
          >
            <Button
              theme={theme}
              size="sm"
              variant="ghost"
              icon="ArrowLeft"
              label="返回任务列表"
              onPress={() => setNarrowDetailOpen(false)}
            />
          </View>
          {detailContent}
        </View>
      ) : (
        <TriageQueuePane
          theme={theme}
          queue={queue}
          selectedId={effectiveSelectedId}
          readOnly={readOnly}
          collapsedOverrides={collapsedOverrides}
          onToggleGroup={handleToggleGroup}
          onSelectId={handleSelectId}
          onClearSearch={() => setQuery("")}
          onCreate={() => setStartOpen(true)}
        />
      )}

      <FactoryV2StartModal
        theme={theme}
        hostId={host.id}
        open={startOpen}
        readOnly={readOnly}
        onOpenChange={setStartOpen}
        onStarted={(started) => {
          setQuery("");
          setSelectedId(started.id);
          if (!dualPane) setNarrowDetailOpen(true);
        }}
      />

      <Modal title="软件工厂设置" open={settingsOpen} onOpenChange={setSettingsOpen}>
        <Modal.Content scrollable={false}>
          {settingsOpen ? <FactoryV2SettingsScreen {...props} /> : null}
        </Modal.Content>
      </Modal>
    </View>
  );
}
