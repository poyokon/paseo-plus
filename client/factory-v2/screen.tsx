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
import { FactoryV2Drawers } from "./drawers";
import {
  FactoryV2ConstraintsStrip,
  FactoryV2FocusCard,
  FactoryV2PhaseStepper,
} from "./focus-cards";
import {
  HUMAN_EXECUTION_KIND_LABELS,
  buildInboxBucketsV2,
  formatCompactTimeV2,
  legacySelectionId,
  parseLegacySelectionId,
  primaryConversationAgentId,
  resolveSelectedRunId,
  runStatusBadgeV2,
  runTitleV2,
  safeUrlV2,
  summarizeSidebarIndicatorsV2,
  type InboxBucketsV2,
  type InboxGroupKey,
} from "./model";
import { FactoryV2SettingsScreen } from "./settings";
import { FactoryV2StartModal } from "./start-modal";
import { openFactoryV2Panel, useFactoryV2Feed } from "./store";

const DUAL_PANE_MIN_WIDTH = 840;
const INBOX_PANE_WIDTH = 320;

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
                    color: item.key === "waiting" ? t.foreground : t.muted,
                    fontSize: 11,
                    fontWeight: item.key === "waiting" ? "600" : "400",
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

function InboxExceptionRow({
  theme,
  run,
  selected,
  hostId,
  navigation,
  onSelect,
}: {
  theme: PluginTheme;
  run: FactoryRunV2;
  selected: boolean;
  hostId: string;
  navigation: PluginScreenProps["navigation"];
  onSelect(): void;
}) {
  const t = createUiTokens(theme);
  const workspaceLayout = useWorkspaceLayout(run.workspaceId);
  const status = runStatusBadgeV2(run);
  const projectLabel = run.projectName.trim() || run.workspaceName.trim() || "项目";
  const timeLabel = formatCompactTimeV2(run.updatedAt);
  const conversationAgentId = primaryConversationAgentId(run);

  function enterConversation() {
    try {
      openFactoryV2Panel(workspaceLayout, run.id);
    } catch {
    }
    if (conversationAgentId && navigation) {
      navigation.openAgent({ agentId: conversationAgentId, serverId: hostId });
      return;
    }
    navigation?.openWorkspace({ workspaceId: run.workspaceId, serverId: hostId });
  }

  return (
    <View
      style={{
        borderRadius: radius.medium,
        borderWidth: stroke.thin,
        borderColor: selected ? t.border : "transparent",
        backgroundColor: selected ? t.surface2 : "transparent",
        padding: space.sm,
        gap: space.xs,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected }}
        onPress={onSelect}
        style={({ pressed }) => ({
          gap: 3,
          opacity: pressed ? 0.78 : 1,
        })}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.xs }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flex: 1, minWidth: 0 }}>
            <StatusDot theme={theme} tone={status.tone} size={6} />
            <Text
              numberOfLines={1}
              style={{
                color: t.foreground,
                fontSize: font.body,
                fontWeight: selected ? "600" : "500",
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
        <Text numberOfLines={1} style={{ color: t.muted, fontSize: font.small, paddingLeft: 14 }}>
          {[projectLabel, status.label, HUMAN_EXECUTION_KIND_LABELS[run.executionKind]].join(" · ")}
        </Text>
      </Pressable>
      {navigation ? (
        <View style={{ paddingLeft: 14, flexDirection: "row", alignItems: "center" }}>
          <Button
            theme={theme}
            size="sm"
            variant="ghost"
            icon="MessageSquare"
            label="进入对话处理"
            onPress={enterConversation}
          />
        </View>
      ) : null}
    </View>
  );
}

function InboxRunRow({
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
  const status = runStatusBadgeV2(run);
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
        borderColor: selected ? t.border : "transparent",
        backgroundColor: selected ? t.surface2 : pressed ? t.surface2 : "transparent",
        gap: 3,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.xs }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flex: 1, minWidth: 0 }}>
          <StatusDot theme={theme} tone={status.tone} size={6} />
          <Text
            numberOfLines={1}
            style={{
              color: t.foreground,
              fontSize: font.body,
              fontWeight: selected ? "600" : "500",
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
      <Text numberOfLines={1} style={{ color: t.muted, fontSize: font.small, paddingLeft: 14 }}>
        {projectLabel} · {status.label}
      </Text>
    </Pressable>
  );
}

function InboxLegacyRow({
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
        gap: 3,
      })}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.xs }}>
        <Text
          numberOfLines={1}
          style={{
            color: t.foreground,
            fontSize: font.body,
            fontWeight: selected ? "600" : "400",
            flexShrink: 1,
          }}
        >
          {item.title.trim() || item.id.slice(0, 8)}
        </Text>
        {timeLabel ? (
          <Text style={{ color: t.muted, fontSize: 11, flexShrink: 0 }}>{timeLabel}</Text>
        ) : null}
      </View>
      <Text numberOfLines={1} style={{ color: t.muted, fontSize: font.small }}>
        {item.projectName || "历史项目"} · 只读归档
      </Text>
    </Pressable>
  );
}

function InboxGroupHeader({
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
        <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} size={13} color={t.muted} />
        <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>{title}</Text>
      </View>
      <Text style={{ color: t.muted, fontSize: font.small }}>{count}</Text>
    </Pressable>
  );
}

function InboxQueuePane({
  theme,
  inbox,
  selectedId,
  readOnly,
  hostId,
  navigation,
  collapsedOverrides,
  onToggleGroup,
  onSelectId,
  onClearSearch,
  onCreate,
}: {
  theme: PluginTheme;
  inbox: InboxBucketsV2;
  selectedId: string | null;
  readOnly: boolean;
  hostId: string;
  navigation: PluginScreenProps["navigation"];
  collapsedOverrides: Partial<Record<InboxGroupKey, boolean>>;
  onToggleGroup(key: InboxGroupKey, defaultCollapsed: boolean): void;
  onSelectId(id: string): void;
  onClearSearch(): void;
  onCreate(): void;
}) {
  const t = createUiTokens(theme);
  const totalVisible = inbox.counts.matched + inbox.counts.legacy;

  if (totalVisible === 0) {
    return (
      <View style={{ padding: space.lg, gap: space.sm }}>
        <Text style={{ color: t.muted, fontSize: font.body }}>
          {inbox.query ? `没有匹配「${inbox.query}」的任务。` : "还没有任务，点下面开始第一个。"}
        </Text>
        {inbox.query ? (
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

  const legacyCollapsed = collapsedOverrides.legacy ?? inbox.legacyGroup.defaultCollapsed;

  return (
    <ScrollView
      style={{ flex: 1 }}
      contentContainerStyle={{ padding: space.sm, gap: space.md }}
    >
      {inbox.groups.map((group) => {
        if (group.runs.length === 0) return null;
        const collapsed = collapsedOverrides[group.key] ?? group.defaultCollapsed;
        return (
          <View key={group.key} style={{ gap: 2 }}>
            <InboxGroupHeader
              theme={theme}
              title={group.title}
              count={group.runs.length}
              collapsed={collapsed}
              onToggle={() => onToggleGroup(group.key, group.defaultCollapsed)}
            />
            {!collapsed
              ? group.runs.map((run) =>
                  group.key === "exceptions" ? (
                    <InboxExceptionRow
                      key={run.id}
                      theme={theme}
                      run={run}
                      selected={selectedId === run.id}
                      hostId={hostId}
                      navigation={navigation}
                      onSelect={() => onSelectId(run.id)}
                    />
                  ) : (
                    <InboxRunRow
                      key={run.id}
                      theme={theme}
                      run={run}
                      selected={selectedId === run.id}
                      onSelect={() => onSelectId(run.id)}
                    />
                  ),
                )
              : null}
          </View>
        );
      })}

      {inbox.legacyGroup.runs.length > 0 ? (
        <View style={{ gap: 2 }}>
          <InboxGroupHeader
            theme={theme}
            title={inbox.legacyGroup.title}
            count={inbox.legacyGroup.runs.length}
            collapsed={legacyCollapsed}
            onToggle={() => onToggleGroup("legacy", inbox.legacyGroup.defaultCollapsed)}
          />
          {!legacyCollapsed
            ? inbox.legacyGroup.runs.map((item) => {
                const selection = legacySelectionId(item.id);
                return (
                  <InboxLegacyRow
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
        maxWidth: 860,
        width: "100%",
        alignSelf: "center",
      }}
    >
      <View style={{ gap: space.xs }}>
        <Text style={{ color: t.muted, fontSize: font.small }}>
          {[
            "历史记录（只读）",
            item.projectName || "历史项目",
            item.status,
            item.updatedAt ? new Date(item.updatedAt).toLocaleString() : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>
        <Text style={{ color: t.foreground, fontSize: font.heading, fontWeight: "700" }}>
          {item.title.trim() || item.id}
        </Text>
      </View>

      <Card theme={theme} style={{ borderWidth: stroke.thin, borderColor: t.border }}>
        <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>归档摘要</Text>
        <Text selectable style={{ color: t.foreground, fontSize: font.body, lineHeight: 22 }}>
          {item.summary?.trim() || "该历史记录没有详细摘要。"}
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

      <Text style={{ color: t.muted, fontSize: font.small, lineHeight: 19 }}>
        这是旧版留存的只读归档记录，不会修改原有数据。
      </Text>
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
  const status = runStatusBadgeV2(run);
  const conversationAgentId = primaryConversationAgentId(run);
  const canPause = run.status === "running" && run.phase !== "review";
  const canResume = run.status === "interrupted";

  function enterConversationWorkspace() {
    try {
      openFactoryV2Panel(workspaceLayout, run.id);
    } catch {
      toast.show("正在跳转到对应工作区", { variant: "default", durationMs: 1400 });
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
      toast.show(action === "pause" ? "已暂停" : "已继续执行", {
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
        maxWidth: 860,
        width: "100%",
        alignSelf: "center",
      }}
    >
      <View style={{ ...row, justifyContent: "space-between" }}>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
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
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
            <StatusDot theme={theme} tone={status.tone} size={6} />
            <Text numberOfLines={1} style={{ color: t.muted, fontSize: font.small, flexShrink: 1 }}>
              {[
                status.label,
                HUMAN_EXECUTION_KIND_LABELS[run.executionKind],
                run.projectName || "项目",
                formatCompactTimeV2(run.updatedAt),
              ]
                .filter(Boolean)
                .join(" · ")}
            </Text>
          </View>
        </View>
        <View style={row}>
          {navigation ? (
            <Button
              theme={theme}
              size="sm"
              variant="secondary"
              icon="MessageSquare"
              label="进入对话处理"
              onPress={enterConversationWorkspace}
            />
          ) : null}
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
        </View>
      </View>

      <FactoryV2PhaseStepper theme={theme} run={run} compact={layout.compact} />

      <FactoryV2FocusCard
        theme={theme}
        run={run}
        readOnly={readOnly}
        onOpenAgent={openAgent}
      />

      <FactoryV2ConstraintsStrip theme={theme} run={run} />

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
      <Icon name="Factory" size={28} color={t.muted} />
      <Text style={{ color: t.foreground, fontSize: font.heading, fontWeight: "700" }}>
        软件工厂已就绪
      </Text>
      <Text style={{ color: t.muted, fontSize: font.body, textAlign: "center", maxWidth: 420, lineHeight: 21 }}>
        在任意工作区输入 /factory 或点击下方新建任务：先只读调查与你定方向，代码改动按需隔离 Worktree，运维与调研直接出报告。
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
  const { theme, layout, host, params, navigation } = props;
  const t = createUiTokens(theme);
  const feed = useFactoryV2Feed();

  const [containerWidth, setContainerWidth] = useState(0);
  const [query, setQuery] = useState("");
  const [lastParamRunId, setLastParamRunId] = useState<string | undefined>(params.runId);
  const [selectedId, setSelectedId] = useState<string | null>(params.runId ?? null);
  const [narrowDetailOpen, setNarrowDetailOpen] = useState(Boolean(params.runId));
  const [collapsedOverrides, setCollapsedOverrides] = useState<Partial<Record<InboxGroupKey, boolean>>>({});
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
  const inbox = useMemo(
    () => buildInboxBucketsV2(feed.runs, feed.legacyRuns, query),
    [feed.runs, feed.legacyRuns, query],
  );
  const effectiveSelectedId = resolveSelectedRunId(selectedId, feed.runs, inbox);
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

  function handleToggleGroup(key: InboxGroupKey, defaultCollapsed: boolean) {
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
          <Icon name="Factory" size={17} color={t.foreground} />
          <Text style={{ color: t.foreground, fontSize: font.title, fontWeight: "700" }}>
            软件工厂
          </Text>
          {inbox.counts.exceptions > 0 ? (
            <Text style={{ color: t.muted, fontSize: font.small }}>
              · {inbox.counts.exceptions} 需要你处理
            </Text>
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
          <View style={{ flex: 1, maxWidth: 240, minWidth: 140 }}>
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
            variant="secondary"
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
          <Text style={{ color: t.muted, fontSize: font.body }}>正在加载任务列表…</Text>
        </View>
      ) : dualPane ? (
        <View style={{ flex: 1, flexDirection: "row", minHeight: 0 }}>
          <View
            style={{
              width: INBOX_PANE_WIDTH,
              borderRightWidth: stroke.thin,
              borderRightColor: t.border,
              backgroundColor: t.surface1,
              minHeight: 0,
            }}
          >
            <InboxQueuePane
              theme={theme}
              inbox={inbox}
              selectedId={effectiveSelectedId}
              readOnly={readOnly}
              hostId={host.id}
              navigation={navigation}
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
              label="返回列表"
              onPress={() => setNarrowDetailOpen(false)}
            />
          </View>
          {detailContent}
        </View>
      ) : (
        <InboxQueuePane
          theme={theme}
          inbox={inbox}
          selectedId={effectiveSelectedId}
          readOnly={readOnly}
          hostId={host.id}
          navigation={navigation}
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
