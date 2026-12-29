import type { PluginTheme } from "@getpaseo/plugin";
import {
  openExternalUrl,
  useHosts,
  useWorkspaceLayout,
  type PluginHostSummary,
  type PluginScreenProps,
  type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo, useState, type ReactNode } from "react";
import { Pressable, Text, View, type LayoutChangeEvent } from "react-native";
import {
  FACTORY_SCREEN_ID,
  isFactoryPermissionWaiting,
  isFactoryWaitingRun,
  type FactoryRun,
  type FactoryRunSafety,
} from "../../shared/factory";
import { DesignInbox, inboxSelectionTheme, useDesignInbox } from "../design-inbox/screen";
import { Button, ConfirmBar, Notice, SearchField, StatusDot, row } from "../ui/primitives";
import { createUiTokens, font, radius, readableSurfaceTheme, readableTextColor, space, stroke } from "../ui/tokens";
import { FactoryArtifactBench } from "./artifact-bench";
import { ConversationSample } from "./conversation-sample";
import {
  buildFactoryHostLabels,
  collectFleetFactoryRuns,
  isFactoryHostConnected,
  isHostSummaryOnline,
  type FactoryHost,
} from "./host-registry";
import {
  batchCleanupRows,
  batchSkipLabel,
  buildRunSessions,
  buildScopedKanbanColumns,
  primaryConversationAgentId,
  resolveScopedWorkbenchSelection,
  runTitle,
  scopedFactoryRunKey,
  sessionSelectionId,
  summarizeSidebarIndicators,
  workbenchRunOverview,
  type KanbanColumnKey,
  type RunSessionItem,
  type ScopedFactoryRun,
  type ScopedKanbanColumn,
} from "./model";
import { FactorySessionDetailView } from "./session-detail";
import { FactorySettingsScreen } from "./settings";
import { FactoryStartModal } from "./start-modal";
import {
  disconnectedFactoryStore,
  FactoryStoreProvider,
  openFactoryPanel,
  useFactoryFeed,
  useFactoryHosts,
  useFactoryStore,
  type FactoryFeed,
  type FactoryStore,
} from "./store";

const DUAL_PANE_MIN_WIDTH = 840;
const KANBAN_BOARD_MIN_WIDTH = 920;
const RAIL_WIDTH = 320;
const BOARD_MAX_WIDTH = 1360;

export function isDualPaneWorkbench(compact: boolean, width: number): boolean {
  return !compact && Number.isFinite(width) && width >= DUAL_PANE_MIN_WIDTH;
}

type ScreenFactoryRunEntry = ScopedFactoryRun<{
  feed: FactoryFeed;
  store: FactoryStore | null;
  readOnly: boolean;
}>;

type ResolvedHostOption = {
  id: string;
  label: string;
  status: PluginHostSummary["status"];
  connected: boolean;
  tone: "success" | "warning" | "danger" | "muted";
  feed: FactoryFeed | null;
  store: FactoryStore | null;
};

function MaybeFactoryStoreProvider({
  store,
  children,
}: {
  store: FactoryStore | null;
  children: ReactNode;
}) {
  return <FactoryStoreProvider store={store ?? disconnectedFactoryStore}>{children}</FactoryStoreProvider>;
}

function HostTag({ theme, label }: { theme: PluginTheme; label: string }) {
  const t = createUiTokens(theme);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 3,
        paddingHorizontal: 6,
        paddingVertical: 1,
        borderRadius: radius.small,
        borderWidth: stroke.thin,
        borderColor: t.border,
        backgroundColor: t.surface1,
        maxWidth: 160,
      }}
    >
      <Icon name="Server" size={10} color={t.muted} />
      <Text numberOfLines={1} style={{ color: t.muted, fontSize: 11, fontWeight: "500" }}>
        {label}
      </Text>
    </View>
  );
}

export function FactorySidebarItem({
  theme,
  host,
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  const feed = useFactoryFeed();
  const hosts = useHosts();
  const registeredHosts = useFactoryHosts();
  const t = createUiTokens(theme);
  const runs = useMemo(
    () => collectFleetFactoryRuns(registeredHosts, hosts, host?.id ?? null, feed),
    [registeredHosts, hosts, host?.id, feed],
  );
  const summary = summarizeSidebarIndicators(runs);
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

type FactoryView = "split" | "board" | "design";

function ViewModeToggle({ theme, value, onChange, board, count }: {
  theme: PluginTheme; value: FactoryView; onChange(next: FactoryView): void; board: boolean; count: number;
}) {
  return <View style={{ ...row, gap: space.xs }}>
    <Button theme={theme} label="工作台" variant="ghost" selected={value === "split" || (!board && value === "board")}
      onPress={() => onChange("split")} />
    {board && <Button theme={theme} label="看板" variant="ghost" selected={value === "board"} onPress={() => onChange("board")} />}
    <Button theme={inboxSelectionTheme(theme)} label={count > 0 ? `设计学习 (${count})` : "设计学习"} variant="ghost" selected={value === "design"}
      accessibilityLabel={`设计学习，${count} 条待审`} onPress={() => onChange("design")} />
  </View>;
}

function HostFilterBar({
  theme,
  options,
  value,
  onChange,
}: {
  theme: PluginTheme;
  options: readonly ResolvedHostOption[];
  value: string;
  onChange(next: string): void;
}) {
  const t = createUiTokens(theme);
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: space.xs,
        paddingHorizontal: space.lg,
        paddingVertical: space.xs,
        borderBottomWidth: stroke.thin,
        borderBottomColor: t.border,
        backgroundColor: t.surface0,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="筛选主机 · 全部主机"
        accessibilityState={{ selected: value === "all" }}
        onPress={() => onChange("all")}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          minHeight: 32,
          paddingHorizontal: 10,
          paddingVertical: 4,
          borderRadius: radius.medium,
          borderWidth: stroke.thin,
          borderColor: value === "all" ? t.accent : t.border,
          backgroundColor: value === "all" ? t.accentSoft : pressed ? t.surface2 : t.surface1,
        })}
      >
        <Text
          style={{
            color: value === "all" ? t.foreground : t.muted,
            fontSize: font.small,
            fontWeight: value === "all" ? "600" : "500",
          }}
        >
          全部主机
        </Text>
      </Pressable>
      {options.map((item) => {
        const active = value === item.id;
        return (
          <Pressable
            key={item.id}
            accessibilityRole="button"
            accessibilityLabel={`筛选主机 · ${item.label}`}
            accessibilityState={{ selected: active }}
            onPress={() => onChange(item.id)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              minHeight: 32,
              paddingHorizontal: 10,
              paddingVertical: 4,
              borderRadius: radius.medium,
              borderWidth: stroke.thin,
              borderColor: active ? t.accent : t.border,
              backgroundColor: active ? t.accentSoft : pressed ? t.surface2 : t.surface1,
              opacity: item.status === "offline" ? 0.65 : 1,
            })}
          >
            <StatusDot theme={theme} tone={item.tone} size={6} />
            <Text
              numberOfLines={1}
              style={{
                color: active ? t.foreground : t.muted,
                fontSize: font.small,
                fontWeight: active ? "600" : "500",
              }}
            >
              {item.label}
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

function WorkbenchTaskRow({
  theme,
  run,
  hostLabel,
  selected,
  onSelect,
}: {
  theme: PluginTheme;
  run: FactoryRun;
  hostLabel?: string;
  selected: boolean;
  onSelect(): void;
}) {
  const t = createUiTokens(theme);
  const overview = workbenchRunOverview(run);
  const statusColor = overview.tone
    ? readableTextColor(t.statusTones[overview.tone], t.surface0, t.surface1, t.surface2)
    : t.muted;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onSelect}
      style={({ pressed }) => ({
        paddingHorizontal: space.md,
        paddingVertical: space.sm,
        gap: 3,
        backgroundColor: selected || pressed ? t.surface2 : "transparent",
        borderLeftWidth: 2,
        borderLeftColor: selected ? t.accent : "transparent",
      })}
    >
      <Text numberOfLines={2} style={{ color: t.foreground, fontSize: font.body, lineHeight: 20, fontWeight: "600" }}>
        {runTitle(run)}
      </Text>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
        <Text style={{ color: statusColor, fontSize: font.small, lineHeight: 18 }}>
          {overview.status}
        </Text>
        {hostLabel ? <HostTag theme={theme} label={hostLabel} /> : null}
      </View>
    </Pressable>
  );
}

function KanbanTaskCard({
  theme,
  run,
  hostLabel,
  isCurrentHost,
  selected,
  first = false,
  onSelect,
  onOpenChat,
  archiveAction,
}: {
  theme: PluginTheme;
  run: FactoryRun;
  hostLabel?: string;
  isCurrentHost: boolean;
  selected: boolean;
  first?: boolean;
  onSelect(): void;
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

  return (
    <View
      style={{
        borderTopWidth: first ? 0 : stroke.thin,
        borderTopColor: t.border,
      }}
    >
      <WorkbenchTaskRow theme={theme} run={run} hostLabel={hostLabel} selected={selected} onSelect={onSelect} />
      {archiveAction || onOpenChat ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.md, paddingBottom: space.sm }}>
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
                minHeight: 44,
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
              accessibilityLabel={isFactoryPermissionWaiting(run) ? "查看授权请求" : "进入对话处理"}
              onPress={(event) => {
                event.stopPropagation?.();
                if (isCurrentHost) {
                  try {
                    openFactoryPanel(workspaceLayout, run.id);
                  } catch {
                  }
                }
                onOpenChat();
              }}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 7,
                paddingVertical: 3,
                minHeight: 44,
                borderRadius: radius.small,
                borderWidth: stroke.thin,
                borderColor: t.border,
                backgroundColor: pressed ? t.surface2 : t.surface0,
              })}
            >
              <Icon name="MessageSquare" size={11} color={t.foreground} />
              <Text style={{ color: t.foreground, fontSize: 11, fontWeight: "500" }}>
                {isFactoryPermissionWaiting(run) ? "查看授权请求" : "对话"}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function SelectedRunBenchPane({
  props,
  runHostId,
  hostLabel,
  store,
  run,
  sessions,
  selectedAgentId,
  readOnly,
  onSelectOverview,
  onSelectSession,
}: {
  props: PluginScreenProps;
  runHostId: string;
  hostLabel?: string;
  store: FactoryStore | null;
  run: FactoryRun;
  sessions: readonly RunSessionItem[];
  selectedAgentId: string | null;
  readOnly: boolean;
  onSelectOverview(): void;
  onSelectSession(agentId: string): void;
}) {
  const { theme, layout, host, navigation } = props;
  const toast = useToast();
  const isCurrentHost = runHostId === host.id;
  const workspaceLayout = useWorkspaceLayout(run.workspaceId);

  function openAgent(agentId: string) {
    if (isCurrentHost) {
      try {
        openFactoryPanel(workspaceLayout, run.id);
      } catch {
      }
    }
    if (navigation) {
      navigation.openAgent({ agentId, serverId: runHostId });
      return;
    }
    if (!isCurrentHost) {
      toast.error("无法打开其他主机的会话");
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
      key={
        selectedAgentId
          ? `${runHostId}:${sessionSelectionId(run.id, selectedAgentId)}`
          : `${runHostId}:${run.id}`
      }
      style={{ flex: 1 }}
      contentContainerStyle={{
        padding: layout.compact ? space.md : space.xl,
        maxWidth: 780,
        width: "100%",
        alignSelf: "flex-start",
        gap: hostLabel ? space.sm : 0,
      }}
    >
      {hostLabel ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
          <HostTag theme={theme} label={hostLabel} />
        </View>
      ) : null}
      <MaybeFactoryStoreProvider store={store}>
        {activeSession ? (
          <FactorySessionDetailView
            key={`${runHostId}:${run.id}:${activeSession.agentId}`}
            theme={theme}
            run={run}
            session={activeSession}
            allSessions={sessions}
            hostId={runHostId}
            readOnly={readOnly}
            onBackToRun={onSelectOverview}
            onSelectSession={onSelectSession}
            onOpenAgent={openAgent}
          />
        ) : (
          <FactoryArtifactBench
            key={`${runHostId}:${run.id}`}
            theme={theme}
            run={run}
            hostId={runHostId}
            readOnly={readOnly}
            showTitle
            workbench
            showConversationLink={Boolean(navigation || (isCurrentHost && workspaceLayout))}
            onOpenWorkspace={navigation ? () => {
              navigation.openWorkspace({ workspaceId: run.workspaceId, serverId: runHostId });
            } : undefined}
            sessions={sessions}
            onSelectSession={onSelectSession}
            onOpenAgent={openAgent}
          />
        )}
      </MaybeFactoryStoreProvider>
    </ScrollView>
  );
}

type BatchCleanupInspection = {
  entries: readonly ScreenFactoryRunEntry[];
  safety?: ReadonlyMap<string, FactoryRunSafety>;
  error?: string;
};

function BatchCleanupDialog({
  theme,
  inspection,
  showHostBadge,
  onClose,
}: {
  theme: PluginTheme;
  inspection: BatchCleanupInspection;
  showHostBadge: boolean;
  onClose(): void;
}) {
  const t = createUiTokens(theme);
  const [skips, setSkips] = useState<Map<string, FactoryRunSafety>>(() => new Map());
  const [selected, setSelected] = useState<string[] | null>(null);
  const [finished, setFinished] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [receipt, setReceipt] = useState<string[]>([]);
  const [error, setError] = useState("");
  const loading = !inspection.safety && !inspection.error;
  const errorMessage = error || inspection.error;

  const rows = useMemo(() => {
    return inspection.entries
      .filter((entry) => !finished.includes(entry.key))
      .flatMap((entry) => {
        const safetyItem = skips.get(entry.key) ?? inspection.safety?.get(entry.key);
        const computed = batchCleanupRows([entry.run], safetyItem ? [safetyItem] : [])[0];
        if (!computed) return [];
        return [{
          ...computed,
          key: entry.key,
          hostId: entry.hostId,
          hostLabel: entry.hostLabel,
          feed: entry.feed,
          readOnly: entry.readOnly,
        }];
      });
  }, [inspection.entries, inspection.safety, skips, finished]);

  const anyWritable = rows.some((row) => !row.readOnly);
  const blocked = !anyWritable || loading || busy;
  const safeKeys = rows.filter((row) => row.safe && !row.readOnly).map((row) => row.key);
  const keys = selected ? selected.filter((key) => safeKeys.includes(key)) : safeKeys.slice(0, 50);

  async function submit(permanent: boolean) {
    if (blocked || keys.length === 0) return;
    setBusy(true);
    setConfirmDelete(false);
    setError("");
    setReceipt([]);
    try {
      const selectedRows = rows.filter((row) => keys.includes(row.key));
      const grouped = new Map<string, { feed: FactoryFeed; hostLabel: string; rows: typeof selectedRows }>();
      for (const row of selectedRows) {
        const bucket = grouped.get(row.hostId) ?? { feed: row.feed, hostLabel: row.hostLabel, rows: [] };
        bucket.rows.push(row);
        grouped.set(row.hostId, bucket);
      }

      const succeededKeys: string[] = [];
      const failedKeys: string[] = [];
      const hostErrors: string[] = [];
      const skippedEntries: { key: string; title: string; hostLabel: string; reason?: FactoryRunSafety["skipReason"] }[] = [];
      const nextSkips = new Map(skips);

      for (const [, group] of grouped) {
        const runIds = group.rows.map((row) => row.runId);
        try {
          const result = permanent
            ? await group.feed.deleteRuns({ runIds, protectPendingWorktrees: true })
            : await group.feed.discardRuns({ runIds });
          const succeededIds = "deletedIds" in result ? result.deletedIds : result.discardedIds;
          for (const id of succeededIds) {
            const match = group.rows.find((row) => row.runId === id);
            if (match) succeededKeys.push(match.key);
          }
          for (const id of result.skippedIds) {
            const match = group.rows.find((row) => row.runId === id);
            const reason = result.skipped?.find((item) => item.runId === id)?.reason;
            if (match) {
              nextSkips.set(match.key, {
                runId: match.runId,
                worktreeStatus: "unknown",
                skipReason: reason,
              });
              skippedEntries.push({
                key: match.key,
                title: match.title,
                hostLabel: match.hostLabel,
                reason,
              });
            }
          }
        } catch (cause) {
          for (const row of group.rows) failedKeys.push(row.key);
          hostErrors.push(showHostBadge ? `[${group.hostLabel}] ${String(cause)}` : String(cause));
        }
      }

      if (succeededKeys.length > 0) {
        setFinished((previous) => [...previous, ...succeededKeys]);
      }
      setSelected(failedKeys);
      setSkips(nextSkips);
      if (hostErrors.length > 0) {
        setError(hostErrors.join("；"));
      }
      if (succeededKeys.length > 0 || skippedEntries.length > 0 || hostErrors.length === 0) {
        const summarySuffix = failedKeys.length > 0 ? `，失败 ${failedKeys.length} 项` : "";
        setReceipt([
          `${permanent ? "已永久删除记录" : "已放弃并归档"} ${succeededKeys.length} 项，跳过 ${skippedEntries.length} 项${summarySuffix}`,
          ...skippedEntries.map((item) => {
            const prefix = showHostBadge ? `[${item.hostLabel}] ${item.title}` : item.title;
            return `${prefix}：${batchSkipLabel(item.reason)}`;
          }),
        ]);
      }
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
            const checked = keys.includes(row.key);
            const disabled = blocked || row.readOnly || !row.safe || confirmDelete || (!checked && keys.length >= 50);
            return (
              <View key={row.key} style={{ gap: space.xs, padding: space.sm, backgroundColor: t.surface1, borderRadius: radius.small }}>
                <Pressable
                  accessibilityRole="checkbox"
                  accessibilityLabel={row.title}
                  accessibilityState={{ checked, disabled }}
                  disabled={disabled}
                  onPress={() =>
                    setSelected(checked ? keys.filter((key) => key !== row.key) : [...keys, row.key])
                  }
                >
                  <Text style={{ color: t.foreground }}>
                    {checked ? "☑" : "☐"} {row.title}{showHostBadge ? ` · ${row.hostLabel}` : ""}
                  </Text>
                  <Text style={{ color: row.safe ? t.muted : t.warning }}>
                    {row.status} · {row.worktreeLabel}{row.skipLabel ? ` · ${row.skipLabel}` : ""}
                  </Text>
                </Pressable>
                {row.prUrl ? (
                  <Pressable
                    accessibilityRole="link"
                    onPress={() => {
                      if (row.prUrl) void openExternalUrl(row.prUrl).catch((cause) => setError(String(cause)));
                    }}
                  >
                    <Text style={{ color: t.info }}>打开 PR</Text>
                  </Pressable>
                ) : null}
              </View>
            );
          })}
          <Text style={{ color: t.muted }}>已选 {keys.length} 项，每次最多 50 项</Text>
          {confirmDelete ? (
            <ConfirmBar
              theme={theme}
              message={`永久删除选中的 ${keys.length} 条任务记录，操作无法撤销。`}
              label="确认永久删除"
              disabled={blocked || !keys.length}
              onConfirm={() => void submit(true)}
              onCancel={() => setConfirmDelete(false)}
            />
          ) : (
            <View style={{ ...row, justifyContent: "space-between" }}>
              <View style={row}>
                <Button theme={theme} variant="primary" label="放弃并归档（保留代码）" busy={busy} showBusyIndicator
                  disabled={blocked || !keys.length} onPress={() => void submit(false)} />
              </View>
              <View style={row}>
                <Button theme={theme} variant="danger" label="永久删除记录（保留代码）"
                  disabled={blocked || !keys.length} onPress={() => setConfirmDelete(true)} />
              </View>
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
  currentHostId,
  showHostBadge,
  onSelect,
  onOpenChat,
  onArchiveRun,
  onArchiveAll,
  onBatchCleanup,
  readOnly = false,
}: {
  theme: PluginTheme;
  column: ScopedKanbanColumn<ScreenFactoryRunEntry>;
  currentHostId: string;
  showHostBadge: boolean;
  onSelect(entry: ScreenFactoryRunEntry): void;
  onOpenChat?(entry: ScreenFactoryRunEntry): void;
  onArchiveRun?: (entry: ScreenFactoryRunEntry) => void;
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
                minHeight: 44,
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
            {column.entries.length}
          </Text>
        </View>
      </View>

      {column.entries.length === 0 ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", paddingVertical: space.xxl }}>
          <Text style={{ color: t.muted, fontSize: font.small }}>暂无任务</Text>
        </View>
      ) : (
        <View>
          {column.entries.map((entry, idx) => (
            <KanbanTaskCard
              key={entry.key}
              theme={theme}
              run={entry.run}
              hostLabel={showHostBadge ? entry.hostLabel : undefined}
              isCurrentHost={entry.hostId === currentHostId}
              selected={false}
              first={idx === 0}
              onSelect={() => onSelect(entry)}
              onOpenChat={onOpenChat ? () => onOpenChat(entry) : undefined}
              archiveAction={
                column.key === "done" && onArchiveRun && !entry.readOnly
                  ? {
                      label: "归档",
                      icon: "Archive",
                      disabled: entry.readOnly,
                      onPress: () => onArchiveRun(entry),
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

function WorkbenchGroupHeading({ theme, title, expanded, onToggle }: {
  theme: PluginTheme;
  title: string;
  expanded: boolean;
  onToggle?: () => void;
}) {
  const t = createUiTokens(theme);
  const label = <Text style={{ color: t.foreground, fontSize: 14, fontWeight: "600" }}>{title}</Text>;
  if (!onToggle) return <View accessibilityRole="header" style={{ minHeight: 44, justifyContent: "center" }}>{label}</View>;
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={onToggle}
      style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flex: 1, minWidth: 0, minHeight: 44 }}>
      <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={13} color={t.muted} />
      {label}
    </Pressable>
  );
}

export function FactoryScreen(props: PluginScreenProps & { staticPreview?: boolean }) {
  return <FactoryWorkspace key={props.host.id} {...props} />;
}

function FactoryWorkspace(props: PluginScreenProps & { staticPreview?: boolean }) {
  const { layout, host, params, navigation } = props;
  const inbox = useDesignInbox();
  const theme = readableSurfaceTheme(props.theme);
  const t = createUiTokens(theme);
  const currentFeed = useFactoryFeed();
  const currentStore = useFactoryStore();
  const hosts = useHosts();
  const registeredHosts = useFactoryHosts();

  const isMultiHost = hosts.length > 1 && !props.staticPreview;
  const hostLabels = useMemo(() => buildFactoryHostLabels(hosts, host), [hosts, host]);

  const toast = useToast();
  const [containerWidth, setContainerWidth] = useState(0);
  const [query, setQuery] = useState("");
  const [cleanupInspection, setCleanupInspection] = useState<BatchCleanupInspection | null>(null);
  const [lastParamRunId, setLastParamRunId] = useState<string | undefined>(params.runId);
  const [lastParamHostId, setLastParamHostId] = useState<string | undefined>(params.hostId);
  const [hostFilter, setHostFilter] = useState<string>(() => params.hostId ?? "all");
  const [selectedId, setSelectedId] = useState<string | null>(params.runId ?? null);
  const [selectedHostId, setSelectedHostId] = useState<string | null>(params.hostId ?? (params.runId ? host.id : null));
  const [viewMode, setViewMode] = useState<FactoryView>(params.tab === "design" ? "design" : "split");
  const [narrowDetailOpen, setNarrowDetailOpen] = useState(Boolean(params.runId));
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [collapsedCols, setCollapsedCols] = useState<Partial<Record<KanbanColumnKey, boolean>>>({});
  const [startOpen, setStartOpen] = useState(false);
  const [startHostPickerOpen, setStartHostPickerOpen] = useState(false);
  const [startTargetHostId, setStartTargetHostId] = useState<string>(host.id);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [sampleOpen, setSampleOpen] = useState(false);

  const destination = params.openId ?? params.tab;
  const [lastTab, setLastTab] = useState(destination);
  if (destination !== lastTab) {
    setLastTab(destination);
    setViewMode(params.tab === "design" ? "design" : "split");
  }
  if (params.runId !== lastParamRunId || params.hostId !== lastParamHostId) {
    setLastParamRunId(params.runId);
    setLastParamHostId(params.hostId);
    if (params.hostId) {
      setHostFilter(params.hostId);
    } else if (params.runId && hostFilter !== "all" && hostFilter !== host.id) {
      setHostFilter("all");
    }
    if (params.runId) {
      setSelectedId(params.runId);
      setSelectedHostId(params.hostId ?? host.id);
      setViewMode("split");
      setNarrowDetailOpen(true);
    }
  }

  const hostOptions = useMemo<ResolvedHostOption[]>(() => {
    const map = new Map<string, ResolvedHostOption>();
    function resolveEntry(hostId: string, summary?: PluginHostSummary): ResolvedHostOption {
      const reg: FactoryHost | undefined = registeredHosts.get(hostId);
      const isCurrent = hostId === host.id;
      const entryFeed = reg?.feed ?? (isCurrent ? currentFeed : null);
      const entryStore = reg?.store ?? (isCurrent ? currentStore : null);
      const status = summary?.status ?? (entryFeed && isFactoryHostConnected(entryFeed) ? "online" : "offline");
      const connected = Boolean(
        entryFeed &&
        isFactoryHostConnected(entryFeed) &&
        status === "online",
      );
      const tone: ResolvedHostOption["tone"] =
        status === "offline"
          ? "muted"
          : status === "error" || Boolean(entryFeed?.error)
            ? "danger"
            : connected
              ? "success"
              : "warning";
      return {
        id: hostId,
        label: hostLabels.get(hostId) ?? summary?.label?.trim() ?? hostId,
        status,
        connected,
        tone,
        feed: entryFeed,
        store: entryStore,
      };
    }

    for (const summary of hosts) {
      map.set(summary.serverId, resolveEntry(summary.serverId, summary));
    }
    for (const [hostId] of registeredHosts) {
      if (!map.has(hostId)) {
        map.set(hostId, resolveEntry(hostId));
      }
    }
    if (!map.has(host.id)) {
      map.set(host.id, resolveEntry(host.id));
    }
    return [...map.values()];
  }, [hosts, registeredHosts, host.id, hostLabels, currentFeed, currentStore]);

  const effectiveHostFilter = !isMultiHost
    ? host.id
    : hostFilter === "all" || hostOptions.some((option) => option.id === hostFilter)
      ? hostFilter
      : "all";
  const showHostBadge = isMultiHost && effectiveHostFilter === "all";

  const scopedEntries = useMemo<ScreenFactoryRunEntry[]>(() => {
    const entries: ScreenFactoryRunEntry[] = [];
    if (effectiveHostFilter === "all") {
      const seenHosts = new Set<string>();
      for (const [hostId, reg] of registeredHosts) {
        if (!isFactoryHostConnected(reg) || !isHostSummaryOnline(hosts, hostId)) continue;
        seenHosts.add(hostId);
        const label = hostLabels.get(hostId) ?? hostId;
        for (const run of reg.feed.runs) {
          entries.push({
            key: scopedFactoryRunKey(hostId, run.id),
            hostId,
            hostLabel: label,
            run,
            feed: reg.feed,
            store: reg.store,
            readOnly: false,
          });
        }
      }
      if (
        !seenHosts.has(host.id) &&
        isFactoryHostConnected(currentFeed) &&
        isHostSummaryOnline(hosts, host.id)
      ) {
        const label = hostLabels.get(host.id) ?? host.id;
        for (const run of currentFeed.runs) {
          entries.push({
            key: scopedFactoryRunKey(host.id, run.id),
            hostId: host.id,
            hostLabel: label,
            run,
            feed: currentFeed,
            store: currentStore,
            readOnly: false,
          });
        }
      }
      return entries;
    }

    const reg = registeredHosts.get(effectiveHostFilter);
    const isCurrent = effectiveHostFilter === host.id;
    const online = isHostSummaryOnline(hosts, effectiveHostFilter);
    const targetFeed = reg && online ? reg.feed : isCurrent ? currentFeed : null;
    const targetStore = reg && online ? reg.store : isCurrent ? currentStore : null;
    if (!targetFeed) return entries;
    const entryReadOnly = targetFeed.connectionState !== "connected" || Boolean(targetFeed.error) || !online;
    const label = hostLabels.get(effectiveHostFilter) ?? effectiveHostFilter;
    for (const run of targetFeed.runs) {
      entries.push({
        key: scopedFactoryRunKey(effectiveHostFilter, run.id),
        hostId: effectiveHostFilter,
        hostLabel: label,
        run,
        feed: targetFeed,
        store: targetStore,
        readOnly: entryReadOnly,
      });
    }
    return entries;
  }, [effectiveHostFilter, registeredHosts, hosts, hostLabels, host.id, currentFeed, currentStore]);

  const writableHosts = useMemo(() => {
    const list = hostOptions.filter((option) => option.connected && option.feed);
    return list.sort((left, right) => {
      if (left.id === host.id) return -1;
      if (right.id === host.id) return 1;
      return left.label.localeCompare(right.label);
    });
  }, [hostOptions, host.id]);

  const selectedHostOption = effectiveHostFilter !== "all"
    ? hostOptions.find((option) => option.id === effectiveHostFilter) ?? null
    : null;
  const activeSingleFeed = effectiveHostFilter === host.id
    ? (registeredHosts.get(host.id)?.feed ?? currentFeed)
    : (selectedHostOption?.feed ?? null);
  const singleHostReadOnly = effectiveHostFilter !== "all"
    ? (!activeSingleFeed || activeSingleFeed.connectionState !== "connected" || Boolean(activeSingleFeed.error) || !isHostSummaryOnline(hosts, effectiveHostFilter))
    : writableHosts.length === 0;
  const canStartNew = effectiveHostFilter === "all" ? writableHosts.length > 0 : !singleHostReadOnly;

  const board = useMemo(
    () => buildScopedKanbanColumns(scopedEntries, query),
    [scopedEntries, query],
  );
  const fallbackQueue = useMemo(
    () => ({
      needsYou: board.columns[1].entries,
      active: board.columns[0].entries,
      completed: query.trim() ? board.columns[2].entries.concat(board.archived) : board.columns[2].entries,
    }),
    [board, query],
  );
  const searching = Boolean(query.trim());
  const matchingEntries = useMemo(
    () => board.columns.flatMap((column) => column.entries).concat(board.archived),
    [board],
  );
  const selection = resolveScopedWorkbenchSelection(
    selectedId,
    selectedHostId,
    searching ? matchingEntries : scopedEntries,
    fallbackQueue,
  );
  const selectedEntry = selection?.entry ?? null;
  const effectiveSelectedSessionAgentId =
    selection?.kind === "session" ? selection.agentId : null;
  const selectedRunSessions = useMemo(
    () =>
      selectedEntry
        ? buildRunSessions(selectedEntry.run, selectedEntry.feed.profiles, selectedEntry.feed.slotBindings)
        : [],
    [selectedEntry],
  );

  const dualPane = isDualPaneWorkbench(layout.compact, containerWidth);
  const canShowBoard = !layout.compact && containerWidth >= KANBAN_BOARD_MIN_WIDTH;

  function handleLayout(event: LayoutChangeEvent) {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    if (nextWidth > 0 && nextWidth !== containerWidth) {
      setContainerWidth(nextWidth);
    }
  }

  function handleSelect(id: string, entryHostId: string) {
    setSelectedId(id);
    setSelectedHostId(entryHostId);
    if (dualPane) {
      setViewMode("split");
    } else {
      setNarrowDetailOpen(true);
    }
  }

  function handleSelectSession(runId: string, agentId: string, entryHostId: string) {
    handleSelect(sessionSelectionId(runId, agentId), entryHostId);
  }

  function openRunChat(entry: ScreenFactoryRunEntry) {
    const agentId = isFactoryPermissionWaiting(entry.run)
      ? entry.run.activeAgentId
      : primaryConversationAgentId(entry.run);
    if (agentId && navigation) {
      navigation.openAgent({ agentId, serverId: entry.hostId });
      return;
    }
    navigation?.openWorkspace({ workspaceId: entry.run.workspaceId, serverId: entry.hostId });
  }

  function openNewTaskFlow() {
    if (!canStartNew) return;
    if (effectiveHostFilter !== "all") {
      setStartTargetHostId(effectiveHostFilter);
      setStartOpen(true);
      return;
    }
    if (writableHosts.length === 1) {
      setStartTargetHostId(writableHosts[0].id);
      setStartOpen(true);
      return;
    }
    setStartHostPickerOpen(true);
  }

  async function handleArchiveEntries(entries: readonly ScreenFactoryRunEntry[], archived: boolean) {
    const writable = entries.filter((entry) => !entry.readOnly);
    if (writable.length === 0) return;
    const grouped = new Map<string, { feed: FactoryFeed; runIds: string[] }>();
    for (const entry of writable) {
      const bucket = grouped.get(entry.hostId) ?? { feed: entry.feed, runIds: [] };
      bucket.runIds.push(entry.run.id);
      grouped.set(entry.hostId, bucket);
    }
    let anyMissed = false;
    try {
      for (const [entryHostId, group] of grouped) {
        const result = await group.feed.archiveRuns({ runIds: group.runIds, archived });
        if (
          archived &&
          selectedEntry &&
          selectedEntry.hostId === entryHostId &&
          result.archivedIds.includes(selectedEntry.run.id)
        ) {
          setSelectedId(null);
          setSelectedHostId(null);
        }
        if (group.runIds.some((id) => !result.archivedIds.includes(id))) {
          anyMissed = true;
        }
      }
      if (anyMissed) {
        toast.error(archived ? "有任务未能归档，请刷新查看。" : "有任务未能恢复，请刷新查看。");
      }
    } catch {
      toast.error(archived ? "归档失败，请刷新后重试。" : "恢复失败，请刷新后重试。");
    }
  }

  const doneEntries = board.columns[2].entries.filter((entry) => !entry.readOnly);
  const waitingEntries = board.columns[1].entries.filter(
    (entry) => !entry.readOnly && isFactoryWaitingRun(entry.run),
  );

  async function openBatchCleanup() {
    if (!waitingEntries.length) return;
    const inspection: BatchCleanupInspection = { entries: waitingEntries };
    setCleanupInspection(inspection);
    const grouped = new Map<string, { feed: FactoryFeed; entries: ScreenFactoryRunEntry[] }>();
    for (const entry of waitingEntries) {
      const bucket = grouped.get(entry.hostId) ?? { feed: entry.feed, entries: [] };
      bucket.entries.push(entry);
      grouped.set(entry.hostId, bucket);
    }
    try {
      const safetyMap = new Map<string, FactoryRunSafety>();
      const errors: string[] = [];
      const results = await Promise.allSettled(
        [...grouped.entries()].map(async ([entryHostId, group]) => {
          const items = await group.feed.inspectRunWorktrees(group.entries.map((entry) => entry.run.id));
          return { entryHostId, items };
        }),
      );
      for (const result of results) {
        if (result.status === "fulfilled") {
          for (const item of result.value.items) {
            safetyMap.set(scopedFactoryRunKey(result.value.entryHostId, item.runId), item);
          }
        } else {
          errors.push(String(result.reason));
        }
      }
      setCleanupInspection((current) =>
        current === inspection
          ? {
              ...inspection,
              safety: safetyMap,
              error: errors.length > 0 ? `工作树检查失败：${errors.join("；")}` : undefined,
            }
          : current,
      );
    } catch (cause) {
      const error = `工作树检查失败：${String(cause)}`;
      setCleanupInspection((current) => current === inspection ? { ...inspection, error } : current);
    }
  }

  const archivedExpanded = archivedOpen || (query.trim().length > 0 && board.archived.length > 0);
  const noMatches = searching && board.totalCount === 0 && board.archived.length === 0;
  const noMatchesMessage = <Text accessibilityLiveRegion="polite" style={{ color: t.foreground, padding: space.md }}>没有匹配的任务</Text>;

  const disconnectedHostLabels = useMemo(() => {
    if (!isMultiHost || effectiveHostFilter !== "all") return [];
    return hostOptions
      .filter((option) => !option.connected)
      .map((option) => option.status === "offline" ? `${option.label}（离线）` : option.label);
  }, [isMultiHost, effectiveHostFilter, hostOptions]);

  const activeActionErrors = useMemo(() => {
    if (effectiveHostFilter !== "all") {
      if (!activeSingleFeed?.actionError) return [];
      return [{
        hostId: effectiveHostFilter,
        label: hostLabels.get(effectiveHostFilter) ?? effectiveHostFilter,
        message: activeSingleFeed.actionError,
        clear: activeSingleFeed.clearActionError,
      }];
    }
    const items: { hostId: string; label: string; message: string; clear(): void }[] = [];
    for (const option of hostOptions) {
      if (option.connected && option.feed?.actionError) {
        items.push({
          hostId: option.id,
          label: option.label,
          message: option.feed.actionError,
          clear: option.feed.clearActionError,
        });
      }
    }
    return items;
  }, [effectiveHostFilter, activeSingleFeed, hostLabels, hostOptions]);

  const railContent = (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space.sm, gap: space.md }}>
      {noMatches ? noMatchesMessage : null}
      {[board.columns[1], board.columns[0], board.columns[2]].map((col) => {
        if (col.entries.length === 0) return null;
        const collapsed = !searching && (collapsedCols[col.key] ?? (col.key === "done" && (board.columns[0].entries.length > 0 || board.columns[1].entries.length > 0)));
        const canArchiveAll = col.key === "done" && doneEntries.length > 0;
        const canCleanup = col.key === "attention" && waitingEntries.length > 0;
        return (
          <View key={col.key} style={{ gap: space.xs }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: space.xs }}>
              <WorkbenchGroupHeading
                theme={theme}
                title={col.title}
                expanded={!collapsed}
                onToggle={searching ? undefined : () => setCollapsedCols((prev) => ({ ...prev, [col.key]: !collapsed }))}
              />
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                {canArchiveAll || canCleanup ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={col.key === "attention" ? "批量清理" : "全部归档已完成任务"}
                    onPress={col.key === "attention" ? () => void openBatchCleanup() : () => void handleArchiveEntries(doneEntries, true)}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 3,
                      paddingHorizontal: 6,
                      minHeight: 44,
                      paddingVertical: 2,
                      borderRadius: radius.small,
                      backgroundColor: pressed ? t.surface2 : "transparent",
                    })}
                  >
                    <Icon name="Archive" size={11} color={t.muted} />
                    <Text style={{ color: t.muted, fontSize: 11, fontWeight: "500" }}>{col.key === "attention" ? "批量清理" : "全部归档"}</Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
            {!collapsed ? (
              <View style={{ gap: 2 }}>
                {col.entries.map((entry) => (
                  <WorkbenchTaskRow
                    key={entry.key}
                    theme={theme}
                    run={entry.run}
                    hostLabel={showHostBadge ? entry.hostLabel : undefined}
                    selected={selectedEntry?.key === entry.key}
                    onSelect={() => handleSelect(entry.run.id, entry.hostId)}
                  />
                ))}
              </View>
            ) : null}
          </View>
        );
      })}

      {board.archived.length > 0 ? (
        <View style={{ gap: space.xs }}>
          <WorkbenchGroupHeading
            theme={theme}
            title="已归档"
            expanded={archivedExpanded}
            onToggle={searching ? undefined : () => setArchivedOpen((open) => !open)}
          />
          {archivedExpanded ? (
            <View style={{ gap: 2 }}>
              {board.archived.map((entry) => (
                <WorkbenchTaskRow
                  key={entry.key}
                  theme={theme}
                  run={entry.run}
                  hostLabel={showHostBadge ? entry.hostLabel : undefined}
                  selected={selectedEntry?.key === entry.key}
                  onSelect={() => handleSelect(entry.run.id, entry.hostId)}
                />
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
    </ScrollView>
  );

  const detailContent = noMatches ? null : selectedEntry ? (
    <SelectedRunBenchPane
      props={{ ...props, theme }}
      runHostId={selectedEntry.hostId}
      hostLabel={showHostBadge ? selectedEntry.hostLabel : undefined}
      store={selectedEntry.store}
      run={selectedEntry.run}
      sessions={selectedRunSessions}
      selectedAgentId={effectiveSelectedSessionAgentId}
      readOnly={selectedEntry.readOnly}
      onSelectOverview={() => handleSelect(selectedEntry.run.id, selectedEntry.hostId)}
      onSelectSession={(agentId) => handleSelectSession(selectedEntry.run.id, agentId, selectedEntry.hostId)}
    />
  ) : (
    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: space.xl, gap: space.md }}>
      <Text style={{ color: t.foreground, fontSize: font.title, fontWeight: "600" }}>还没有任务</Text>
      {canStartNew ? <MonoNewButton theme={theme} label="新建任务" onPress={openNewTaskFlow} /> : null}
    </View>
  );

  const showSample = currentFeed.snapshot?.conversationSample === true && !props.staticPreview;
  if (showSample && sampleOpen) {
    return <ConversationSample theme={theme} onBack={() => setSampleOpen(false)} />;
  }

  const toolbarSummary = [
    board.columns[0].entries.length > 0 ? `进行中 ${board.columns[0].entries.length}` : null,
    board.columns[1].entries.length > 0 ? `待处理 ${board.columns[1].entries.length}` : null,
    board.columns[2].entries.length > 0 ? `已结束 ${board.columns[2].entries.length}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const tabs = <ViewModeToggle theme={theme} value={viewMode} board={canShowBoard} count={inbox.count}
    onChange={mode => { setViewMode(mode); setNarrowDetailOpen(false); setQuery(""); inbox.clear(); }} />;
  if (viewMode === "design") return <View onLayout={handleLayout} style={{ flex: 1, backgroundColor: t.surface0 }}>
    <View style={{ paddingHorizontal: space.lg, paddingVertical: space.sm, borderBottomWidth: stroke.thin, borderColor: t.border }}>{tabs}</View>
    <DesignInbox theme={theme} feed={inbox} width={containerWidth} />
  </View>;

  const resolvedStartHostId = startOpen
    ? startTargetHostId
    : writableHosts.some((option) => option.id === startTargetHostId)
      ? startTargetHostId
      : effectiveHostFilter !== "all"
        ? effectiveHostFilter
        : writableHosts[0]?.id ?? host.id;
  const resolvedStartOption = hostOptions.find((option) => option.id === resolvedStartHostId) ?? null;
  const resolvedStartStore = resolvedStartOption?.store ?? (resolvedStartHostId === host.id ? currentStore : null);
  const resolvedStartReadOnly = resolvedStartOption
    ? !resolvedStartOption.connected
    : resolvedStartHostId === host.id
      ? singleHostReadOnly
      : true;
  const resolvedStartHostLabel = isMultiHost
    ? (resolvedStartOption?.label ?? hostLabels.get(resolvedStartHostId) ?? resolvedStartHostId)
    : undefined;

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
          flexWrap: "wrap",
        }}
      >
        <View style={{ ...row, maxWidth: "100%" }}>
          {!dualPane && narrowDetailOpen ? (
            <Button
              theme={theme}
              variant="ghost"
              icon="ChevronLeft"
              label="任务列表"
              onPress={() => setNarrowDetailOpen(false)}
            />
          ) : null}
          {tabs}
          {canShowBoard && viewMode === "board" && toolbarSummary ? (
            <Text style={{ color: t.muted, fontSize: font.small, fontVariant: ["tabular-nums"] }}>
              {toolbarSummary}
            </Text>
          ) : null}
        </View>

        {dualPane || !narrowDetailOpen || !selectedEntry ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flex: dualPane ? undefined : 1, flexShrink: 1, minWidth: 0 }}>
            <View style={{ width: dualPane ? 200 : undefined, flex: dualPane ? undefined : 1, minWidth: 0 }}>
              <SearchField
                theme={theme}
                value={query}
                onChangeText={setQuery}
                placeholder="搜索任务…"
                accessibilityLabel="搜索任务"
              />
            </View>
            {canStartNew ? (
              <MonoNewButton
                theme={theme}
                label="新建任务"
                disabled={!canStartNew}
                onPress={openNewTaskFlow}
              />
            ) : null}
            {!props.staticPreview ? (
              <Button
                theme={theme}
                size="sm"
                variant="ghost"
                icon="Settings"
                label=""
                accessibilityLabel="设置"
                onPress={() => setSettingsOpen(true)}
              />
            ) : null}
          </View>
        ) : null}
      </View>

      {isMultiHost ? (
        <HostFilterBar
          theme={theme}
          options={hostOptions}
          value={effectiveHostFilter}
          onChange={(next) => {
            setHostFilter(next);
            setSelectedId(null);
            setSelectedHostId(next === "all" ? null : next);
          }}
        />
      ) : null}

      {showSample ? (
        <View style={{ alignSelf: "center", paddingVertical: space.xs }}>
          <Button theme={theme} size="sm" icon="Layers" label="会话卡片示例" onPress={() => setSampleOpen(true)} />
        </View>
      ) : null}

      {effectiveHostFilter !== "all" && activeSingleFeed?.error ? (
        <View style={{ paddingHorizontal: space.lg, paddingTop: space.sm }}>
          <Notice theme={theme} tone="warning" message={`连接异常：${activeSingleFeed.error}`}>
            <Button theme={theme} size="sm" icon="RefreshCw" label="重试" onPress={() => void activeSingleFeed.refresh()} />
          </Notice>
        </View>
      ) : effectiveHostFilter !== "all" && !activeSingleFeed ? (
        <View style={{ paddingHorizontal: space.lg, paddingTop: space.sm }}>
          <Notice
            theme={theme}
            tone="warning"
            message={`主机「${selectedHostOption?.label ?? effectiveHostFilter}」当前离线或未连接软件工厂`}
          />
        </View>
      ) : disconnectedHostLabels.length > 0 ? (
        <View style={{ paddingHorizontal: space.lg, paddingTop: space.sm }}>
          <Notice
            theme={theme}
            tone="warning"
            message={`部分主机未连接：${disconnectedHostLabels.join("、")}`}
          />
        </View>
      ) : null}

      {activeActionErrors.map((item) => (
        <View key={item.hostId} style={{ paddingHorizontal: space.lg, paddingTop: space.sm }}>
          <Notice
            theme={theme}
            tone="danger"
            message={showHostBadge ? `[${item.label}] ${item.message}` : item.message}
          >
            <Button theme={theme} size="sm" variant="ghost" label="关闭" onPress={item.clear} />
          </Notice>
        </View>
      ))}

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
          {noMatches ? noMatchesMessage : board.totalCount === 0 && board.archived.length === 0 ? (
            <View style={{ alignItems: "center", justifyContent: "center", paddingVertical: space.xxl, gap: space.md }}>
              <Icon name="Factory" size={28} color={t.muted} />
              <Text style={{ color: t.foreground, fontSize: font.title, fontWeight: "700" }}>
                还没有任务
              </Text>
              <MonoNewButton
                theme={theme}
                label="新建任务"
                disabled={!canStartNew}
                onPress={openNewTaskFlow}
              />
            </View>
          ) : (
            <View style={{ flexDirection: "row", alignItems: "stretch", gap: space.md }}>
              {board.columns.map((col) => (
                <KanbanColumnView
                  key={col.key}
                  theme={theme}
                  column={col}
                  currentHostId={host.id}
                  showHostBadge={showHostBadge}
                  readOnly={effectiveHostFilter === "all" ? writableHosts.length === 0 : singleHostReadOnly}
                  onSelect={(entry) => handleSelect(entry.run.id, entry.hostId)}
                  onOpenChat={navigation ? openRunChat : undefined}
                  onArchiveRun={col.key === "done" ? (entry) => void handleArchiveEntries([entry], true) : undefined}
                  onBatchCleanup={col.key === "attention" && waitingEntries.length > 0 ? () => void openBatchCleanup() : undefined}
                  onArchiveAll={col.key === "done" && doneEntries.length > 0 ? () => void handleArchiveEntries(doneEntries, true) : undefined}
                />
              ))}
            </View>
          )}

          {board.archived.length > 0 ? (
            <View style={{ gap: space.xs, paddingTop: space.sm }}>
              <WorkbenchGroupHeading
                theme={theme}
                title={`已归档（${board.archived.length}）`}
                expanded={archivedExpanded}
                onToggle={searching ? undefined : () => setArchivedOpen((open) => !open)}
              />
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
                  {board.archived.map((entry, idx) => (
                    <KanbanTaskCard
                      key={entry.key}
                      theme={theme}
                      run={entry.run}
                      hostLabel={showHostBadge ? entry.hostLabel : undefined}
                      isCurrentHost={entry.hostId === host.id}
                      selected={false}
                      first={idx === 0}
                      onSelect={() => handleSelect(entry.run.id, entry.hostId)}
                      archiveAction={{
                        label: "恢复",
                        icon: "RotateCcw",
                        disabled: entry.readOnly || entry.feed.isRunBusy(entry.run.id),
                        onPress: () => void handleArchiveEntries([entry], false),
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
      ) : narrowDetailOpen && selectedEntry ? (
        <View style={{ flex: 1, minHeight: 0 }}>{detailContent}</View>
      ) : (
        <View style={{ flex: 1, minHeight: 0 }}>{railContent}</View>
      )}

      {cleanupInspection ? (
        <BatchCleanupDialog
          theme={theme}
          inspection={cleanupInspection}
          showHostBadge={showHostBadge}
          onClose={() => setCleanupInspection(null)}
        />
      ) : null}

      <Modal open={startHostPickerOpen} onOpenChange={setStartHostPickerOpen} title="选择启动主机">
        <Modal.Content>
          <View style={{ gap: space.sm }}>
            <Text style={{ color: t.muted, fontSize: font.small }}>
              选择要启动新软件工厂任务的在线主机：
            </Text>
            {writableHosts.map((option) => (
              <Button
                key={option.id}
                theme={theme}
                variant={option.id === host.id ? "primary" : "secondary"}
                icon="Server"
                label={option.id === host.id ? `${option.label}（当前主机）` : option.label}
                accessibilityLabel={`在主机 ${option.label} 新建任务`}
                onPress={() => {
                  setStartTargetHostId(option.id);
                  setStartHostPickerOpen(false);
                  setStartOpen(true);
                }}
              />
            ))}
          </View>
        </Modal.Content>
      </Modal>

      <MaybeFactoryStoreProvider store={resolvedStartStore}>
        <FactoryStartModal
          theme={theme}
          hostId={resolvedStartHostId}
          hostLabel={resolvedStartHostLabel}
          open={startOpen}
          readOnly={resolvedStartReadOnly}
          onOpenChange={setStartOpen}
          onStarted={(run) => {
            setSelectedId(run.id);
            setSelectedHostId(resolvedStartHostId);
            setViewMode("split");
            setNarrowDetailOpen(true);
          }}
        />
      </MaybeFactoryStoreProvider>

      <Modal open={settingsOpen} onOpenChange={setSettingsOpen} title="软件工厂设置">
        <Modal.Content scrollable={false}>
          {settingsOpen ? <FactorySettingsScreen theme={theme} layout={layout} host={host} /> : null}
        </Modal.Content>
      </Modal>
    </View>
  );
}
