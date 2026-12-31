import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, useSettings, useSubscription, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import {
  SCRIPT_SCHEDULE_SOURCE,
  deleteScriptSchedule,
  readSchedules,
  runScriptScheduleNow,
  toggleScriptSchedule,
  upsertScriptSchedule,
  watchSchedules,
  type ScheduleFeedPayload,
  type ScriptScheduleConfig,
  type ScriptSchedulePlan,
  type ScriptScheduleUpsertInput,
} from "../../shared/schedules";
import {
  STATE_LABELS,
  fmtSGT,
  fmtSmartTime,
  fmtSpanMin,
  lookupLabel,
  type ScheduleIncident,
  type ScheduleSlotKind,
  type ScheduleTaskViewModel,
  type ScheduleViewModel,
} from "../../shared/schedules-model";
import { botsSettings } from "../../shared/bots";
import { useUpstreamBots } from "../bots/use-upstream";
import { useBotHosts } from "../bots/store";
import { Button, Notice, row } from "../ui/primitives";
import {
  createUiTokens,
  font,
  radius,
  readableSurfaceTheme,
  readableTextColor,
  space,
  stroke,
} from "../ui/tokens";
import { DraftSheetModal } from "./draft-sheet";
import { ScheduleInspector } from "./inspector";
import {
  advanceFeedCursor,
  buildActiveScheduleViewModel,
  buildScheduleBoard,
  changeHistoryPage,
  createFeedSeqCursor,
  createInitialScheduleUiState,
  dotToneColor,
  formatTaskNextLabel,
  groupSlotsByTimestamp,
  hasActiveScheduleFilter,
  incidentStatusTone,
  locateFromIncident,
  resetScheduleFilters,
  resolveScheduleSelection,
  runCategory,
  scheduleBotTargets,
  returnToIncidents,
  selectIncidentRow,
  selectTaskRow,
  selectTaskSlot,
  shouldAcceptFeedPayload,
  slotToneColor,
  switchSourceMode,
  type FeedSeqCursor,
  type ScheduleIncidentScope,
  type RunFilter,
  type ScheduleSourceMode,
  type ScheduleUiState,
  type ScheduleUiTokens,
} from "./model";
import { Toolbar, ChipBar, ScheduleStrip, RunFeed } from "./board";
import { boardSize } from "./board-tokens";

export { SchedulesSidebarItem } from "./sidebar";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

const INCIDENT_SCOPES: readonly ScheduleIncidentScope[] = ["全部", "待核对", "观察中", "已恢复"];

let latestActiveScreenHostId: string | null = null;
let latestActiveScreenInstance: symbol | null = null;

function timelineGlyph(kind: ScheduleSlotKind): string {
  if (kind === "ok" || kind === "succeeded_na") return "✓";
  if (kind === "warn") return "!";
  if (kind === "fail" || kind === "timeout") return "×";
  if (kind === "lost") return "?";
  if (kind === "none") return "·";
  return "";
}

function RulesQuickModal({
  theme,
  open,
  onClose,
}: {
  theme: PluginTheme;
  open: boolean;
  onClose(): void;
}) {
  const t = createUiTokens(theme);
  const rules: readonly (readonly [string, string])[] = [
    [
      "近 7 天与状态筛选",
      "按快照时间回看 7 天，重试合为一轮。执行成功率按成功与失败（含超时）轮次计算。状态筛选覆盖全部记录，告警含业务异常、漏跑、缺采、等待与重试。时间均为新加坡时间。",
    ],
    [
      "四项分离",
      "计划态、执行态、业务健康、采集覆盖各自独立；执行成功但业务未知绝不折算为业务达标。",
    ],
    [
      "不瞎猜漏跑",
      "仅在超过启动宽限且来源覆盖完整、却无启动/跳过记录时判定漏跑；缺采集只记采集缺口。",
    ],
    [
      "恢复门槛",
      "内置演示集需连续 2 轮明确正常才确认恢复；本机实时快照未声明恢复阈值时不自动关闭，保留待核对。",
    ],
    [
      "边界与护栏",
      "Paseo 定时计划与会话心跳为严格只读观测（绝不改写）；本地脚本定时支持启停、试跑（仅抑制自动唤 Bot）与异常按策略唤起 Bot 排查会话。",
    ],
  ];

  return (
    <Modal
      open={open}
      title="判定规则速查"
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
        {rules.map(([title, body]) => (
          <View
            key={title}
            style={{
              paddingBottom: space.md,
              borderBottomWidth: stroke.thin,
              borderColor: t.border,
              gap: space.xs,
            }}
          >
            <Text style={{ fontSize: font.body, fontWeight: "600", color: t.foreground }}>
              {title}
            </Text>
            <Text style={{ fontSize: font.small, color: t.muted, lineHeight: 20 }}>{body}</Text>
          </View>
        ))}
        <View style={{ alignItems: "flex-end" }}>
          <Button theme={theme} label="知道了" variant="primary" onPress={onClose} />
        </View>
      </Modal.Content>
    </Modal>
  );
}

function LegendBar({
  t,
  summaryText,
  hostLabel,
  modeNote,
}: {
  t: ScheduleUiTokens;
  summaryText: string;
  hostLabel?: string;
  modeNote: string;
}) {
  const items: readonly (readonly [string, string])[] = [
    [t.success, "正常"],
    [t.warning, "异常"],
    [t.danger, "失败/漏跑"],
    [t.statusInfo, "运行中"],
    [t.border, "缺采/未知"],
  ];

  return (
    <View
      style={{
        minHeight: 28,
        paddingHorizontal: space.md,
        paddingVertical: space.xs,
        borderTopWidth: stroke.thin,
        borderColor: t.border,
        backgroundColor: t.surface1,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        flexWrap: "wrap",
        gap: space.sm,
      }}
    >
      <Text style={{ fontSize: 11, color: t.muted, fontVariant: ["tabular-nums"] }}>
        {summaryText}
        {hostLabel ? ` · ${hostLabel}` : ""} · {modeNote}
      </Text>
      <View style={{ ...row, gap: space.md }}>
        {items.map(([color, label]) => (
          <View key={label} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color }} />
            <Text style={{ fontSize: 11, color: t.muted }}>{label}</Text>
          </View>
        ))}
      </View>
    </View>
  );
}

function TimelineCenter({
  t,
  vm,
  visibleTasks,
  runFilter,
  selectedTaskId,
  selectedSlotKey,
  compact,
  outExpanded,
  onToggleOutExpanded,
  onSelectTask,
  onSelectSlot,
}: {
  t: ScheduleUiTokens;
  vm: ScheduleViewModel;
  visibleTasks: ScheduleTaskViewModel[];
  runFilter: RunFilter | null;
  selectedTaskId: string | null;
  selectedSlotKey: string | null;
  compact: boolean;
  outExpanded: boolean;
  onToggleOutExpanded(): void;
  onSelectTask(task: ScheduleTaskViewModel): void;
  onSelectSlot(taskId: string, slotKey: string): void;
}) {
  const tl = vm.timeline;
  const visibleSet = new Set(visibleTasks.map((task) => task.id));
  const inWin = tl.inWindowTaskIds
    .map((id) => vm.taskMap.get(id))
    .filter((task): task is ScheduleTaskViewModel => Boolean(task && visibleSet.has(task.id)));
  const outWin = tl.outOfWindowTaskIds
    .map((id) => vm.taskMap.get(id))
    .filter((task): task is ScheduleTaskViewModel => Boolean(task && visibleSet.has(task.id)));

  const showOutOpen =
    outExpanded || Boolean(selectedTaskId && outWin.some((task) => task.id === selectedTaskId));
  const cellWidth = 58;
  const nameColWidth = compact ? 156 : 196;

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: space.lg }}>
      {inWin.length > 0 ? (
        <ScrollView horizontal showsHorizontalScrollIndicator>
          <View>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                borderBottomWidth: stroke.thin,
                borderColor: t.border,
                backgroundColor: t.surface1,
                minHeight: 36,
              }}
            >
              <View style={{ width: nameColWidth, paddingHorizontal: space.md }}>
                <Text style={{ fontSize: 11, fontWeight: "600", color: t.muted }}>任务</Text>
              </View>
              {tl.timestamps.map((ts, idx) => {
                const isBound = idx === tl.asOfBoundaryIndex;
                const label = tl.isDemoWindow ? fmtSGT(ts, "hm") : fmtSGT(ts, "mdhm");
                return (
                  <View
                    key={ts}
                    style={{
                      width: cellWidth,
                      alignItems: "center",
                      justifyContent: "center",
                      borderLeftWidth: isBound ? 2 : stroke.none,
                      borderColor: isBound ? t.accent : "transparent",
                      paddingVertical: 4,
                    }}
                  >
                    {isBound ? (
                      <Text style={{ fontSize: 9, fontWeight: "700", color: t.accent }}>
                        {fmtSGT(vm.asOf, "hm")}
                      </Text>
                    ) : null}
                    <Text
                      numberOfLines={1}
                      style={{
                        fontSize: 10,
                        color: isBound ? t.accent : t.muted,
                        fontFamily: MONO,
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {label}
                    </Text>
                  </View>
                );
              })}
            </View>

            {inWin.map((task) => {
              const isSel = task.id === selectedTaskId;
              const byAt = groupSlotsByTimestamp(runFilter
                ? task.slots.filter((slot) => runCategory(slot.kind) === runFilter) : task.slots);
              return (
                <View
                  key={task.id}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    minHeight: 48,
                    borderBottomWidth: stroke.thin,
                    borderColor: t.border,
                    backgroundColor: isSel ? t.accentSoft : "transparent",
                  }}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={task.raw.title}
                    accessibilityState={{ selected: isSel }}
                    onPress={() => onSelectTask(task)}
                    style={({ pressed }) => ({
                      width: nameColWidth,
                      minHeight: 44,
                      justifyContent: "center",
                      paddingHorizontal: space.md,
                      opacity: pressed ? 0.72 : 1,
                    })}
                  >
                    <Text
                      numberOfLines={1}
                      style={{ fontSize: font.small + 1, fontWeight: "600", color: t.foreground }}
                    >
                      {task.raw.title}
                    </Text>
                    <Text numberOfLines={1} style={{ fontSize: 11, color: t.muted }}>
                      {task.cadenceLabel}
                    </Text>
                  </Pressable>

                  {tl.timestamps.map((ts, idx) => {
                    const isBound = idx === tl.asOfBoundaryIndex;
                    const group = byAt.get(ts);
                    if (!group) {
                      return (
                        <View
                          key={`${task.id}:${ts}`}
                          style={{
                            width: cellWidth,
                            height: 44,
                            alignItems: "center",
                            justifyContent: "center",
                            borderLeftWidth: isBound ? 2 : stroke.none,
                            borderColor: isBound ? t.accent : "transparent",
                          }}
                        >
                          <Text style={{ fontSize: 12, color: t.muted }}>·</Text>
                        </View>
                      );
                    }
                    const slot = group.representative;
                    const multiCount = group.slots.length;
                    const active =
                      isSel && group.slots.some((entry) => entry.slotKey === selectedSlotKey);
                    const bg = slotToneColor(t, slot.kind);
                    const glyph = timelineGlyph(slot.kind);
                    const mutedSq =
                      slot.kind === "none" ||
                      slot.kind === "later" ||
                      slot.kind === "lost" ||
                      slot.kind === "succeeded_unknown";
                    return (
                      <Pressable
                        key={`${task.id}:${ts}`}
                        accessibilityRole="button"
                        accessibilityLabel={`${task.raw.title} ${fmtSGT(ts, "mdhm")}${multiCount > 1 ? ` 共 ${multiCount} 次运行` : ""}`}
                        accessibilityState={{ selected: active }}
                        onPress={() => onSelectSlot(task.id, slot.slotKey)}
                        style={({ pressed }) => ({
                          width: cellWidth,
                          minHeight: 44,
                          height: 44,
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "center",
                          gap: 2,
                          borderLeftWidth: isBound ? 2 : stroke.none,
                          borderColor: isBound ? t.accent : "transparent",
                          opacity: pressed ? 0.7 : 1,
                        })}
                      >
                        <View
                          style={{
                            width: 24,
                            height: 24,
                            borderRadius: radius.small,
                            alignItems: "center",
                            justifyContent: "center",
                            backgroundColor: mutedSq ? t.surface2 : bg,
                            borderWidth: active ? 2 : stroke.none,
                            borderColor: t.foreground,
                          }}
                        >
                          <Text
                            style={{
                              fontSize: 11,
                              fontWeight: "700",
                              color: mutedSq ? t.muted : readableTextColor(t.accentForeground, bg),
                            }}
                          >
                            {glyph}
                          </Text>
                        </View>
                        {multiCount > 1 ? (
                          <Text
                            style={{
                              fontSize: 10,
                              fontWeight: "700",
                              color: mutedSq ? t.muted : bg,
                              fontFamily: MONO,
                            }}
                          >
                            {`×${multiCount}`}
                          </Text>
                        ) : null}
                      </Pressable>
                    );
                  })}
                </View>
              );
            })}
          </View>
        </ScrollView>
      ) : null}

      {outWin.length > 0 ? (
        <View style={{ borderTopWidth: stroke.thin, borderColor: t.border }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`时间窗外任务 ${outWin.length} 项`}
            accessibilityState={{ expanded: showOutOpen }}
            onPress={onToggleOutExpanded}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: space.xs,
              minHeight: 44,
              paddingHorizontal: space.md,
              backgroundColor: pressed ? t.surface2 : t.surface1,
            })}
          >
            <Icon name={showOutOpen ? "ChevronDown" : "ChevronRight"} size={14} color={t.muted} />
            <Text numberOfLines={1} style={{ flex: 1, fontSize: font.small, color: t.muted }}>
              {tl.isDemoWindow
                ? `非 5 分钟时间窗任务（${outWin.length} 项：${outWin.map((x) => x.raw.title).join(" · ")}）`
                : `时间窗外任务（${outWin.length} 项：本 9 时刻窗口内无执行记录）`}
            </Text>
          </Pressable>

          {showOutOpen ? (
            <View>
              {outWin.map((task) => {
                const isSel = task.id === selectedTaskId;
                const nextInfo = formatTaskNextLabel(task, vm.asOf);
                return (
                  <Pressable
                    key={task.id}
                    accessibilityRole="button"
                    accessibilityLabel={`${task.raw.title} ${task.shortDiag}`}
                    accessibilityState={{ selected: isSel }}
                    onPress={() => onSelectTask(task)}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: space.sm,
                      minHeight: 50,
                      paddingHorizontal: space.md,
                      borderBottomWidth: stroke.thin,
                      borderColor: t.border,
                      backgroundColor: isSel
                        ? t.accentSoft
                        : pressed
                          ? t.surface2
                          : "transparent",
                    })}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flex: 1 }}>
                      <View
                        style={{
                          width: 8,
                          height: 8,
                          borderRadius: 4,
                          backgroundColor: dotToneColor(t, task.dotTone),
                        }}
                      />
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text
                          numberOfLines={1}
                          style={{ fontSize: font.body, fontWeight: "600", color: t.foreground }}
                        >
                          {task.raw.title}
                        </Text>
                        <Text numberOfLines={1} style={{ fontSize: font.small, color: t.muted }}>
                          {task.cadenceLabel} · {task.shortDiag}
                        </Text>
                      </View>
                    </View>
                    <Text
                      style={{
                        fontSize: font.small,
                        color: nextInfo.isWarn ? t.warning : t.muted,
                        fontFamily: MONO,
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {nextInfo.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
        </View>
      ) : null}
    </ScrollView>
  );
}

function IncidentsCenter({
  theme,
  t,
  vm,
  incScope,
  scopedIncidents,
  incidents,
  selectedIncidentId,
  compact,
  filterActive,
  onChangeScope,
  onSelectIncident,
  onResetFilters,
}: {
  theme: PluginTheme;
  t: ScheduleUiTokens;
  vm: ScheduleViewModel;
  incScope: ScheduleIncidentScope;
  scopedIncidents: ScheduleIncident[];
  incidents: ScheduleIncident[];
  selectedIncidentId: string | null;
  compact: boolean;
  filterActive: boolean;
  onChangeScope(scope: ScheduleIncidentScope): void;
  onSelectIncident(incident: ScheduleIncident): void;
  onResetFilters(): void;
}) {
  const forceDate = vm.datasetKind !== "demo";
  return (
    <View style={{ flex: 1 }}>
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          gap: space.xs,
          paddingHorizontal: space.md,
          paddingVertical: space.sm,
          borderBottomWidth: stroke.thin,
          borderColor: t.border,
          backgroundColor: t.surface1,
        }}
      >
        {INCIDENT_SCOPES.map((scope) => {
          const count =
            scope === "全部"
              ? scopedIncidents.length
              : scopedIncidents.filter((inc) => inc.status === scope).length;
          const active = incScope === scope;
          return (
            <Pressable
              key={scope}
              accessibilityRole="button"
              accessibilityLabel={`${scope} ${count}`}
              accessibilityState={{ selected: active }}
              onPress={() => onChangeScope(scope)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                minHeight: compact ? 44 : 28,
                paddingHorizontal: space.sm + 2,
                borderRadius: radius.small,
                backgroundColor: active ? t.accentSoft : pressed ? t.surface2 : "transparent",
                borderWidth: active ? stroke.thin : stroke.none,
                borderColor: t.accent,
              })}
            >
              <Text
                style={{
                  fontSize: font.small,
                  fontWeight: active ? "600" : "400",
                  color: active ? t.accent : t.foreground,
                }}
              >
                {scope}
              </Text>
              <Text
                style={{
                  fontSize: 11,
                  color: active ? t.accent : t.muted,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {count}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {incidents.length === 0 ? (
        <View
          style={{
            flex: 1,
            alignItems: "center",
            justifyContent: "center",
            padding: space.xl,
            gap: space.md,
          }}
        >
          <Text style={{ fontSize: font.small, color: t.muted }}>
            当前筛选条件下没有异常事件
          </Text>
          {filterActive ? (
            <Button
              theme={theme}
              size="sm"
              minTargetSize={compact ? 44 : undefined}
              label="重置筛选"
              onPress={onResetFilters}
            />
          ) : null}
        </View>
      ) : (
        <ScrollView style={{ flex: 1 }}>
          {incidents.map((inc) => {
            const isSel = inc.id === selectedIncidentId;
            const dotColor =
              inc.category === "miss"
                ? t.danger
                : inc.category === "warn"
                  ? t.warning
                  : inc.category === "lost"
                    ? t.muted
                    : inc.status === "已恢复"
                      ? t.success
                      : t.danger;
            const spanText =
              inc.firstAt === null && inc.lastAt === null
                ? "尚无历史可信快照"
                : inc.firstAt === inc.lastAt
                  ? fmtSmartTime(inc.firstAt, vm.asOf, forceDate)
                  : `${fmtSmartTime(inc.firstAt, vm.asOf, forceDate)} → ${fmtSmartTime(inc.lastAt, vm.asOf, forceDate)}`;
            const hitLabel =
              inc.hitCount > 1 && inc.hitCount !== inc.streakCount
                ? inc.streakCount > 0
                  ? `累计 ${inc.hitCount} 轮 · 连续 ${inc.streakCount} 轮`
                  : `累计 ${inc.hitCount} 轮`
                : `${inc.hitCount} 轮`;
            const tail = inc.recoveredAt
              ? `${fmtSpanMin(inc.firstAt, inc.recoveredAt)}恢复`
              : inc.status === "观察中"
                ? "观察 1/2"
                : hitLabel;
            const stTone = incidentStatusTone(inc.status);
            const stColor =
              stTone === "danger" ? t.danger : stTone === "warning" ? t.warning : t.muted;

            return (
              <Pressable
                key={inc.id}
                accessibilityRole="button"
                accessibilityLabel={`${inc.taskTitle} ${inc.reason} ${inc.status}`}
                accessibilityState={{ selected: isSel }}
                onPress={() => onSelectIncident(inc)}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: space.sm,
                  minHeight: 56,
                  paddingHorizontal: space.md,
                  paddingVertical: space.xs + 2,
                  borderBottomWidth: stroke.thin,
                  borderColor: t.border,
                  backgroundColor: isSel ? t.accentSoft : pressed ? t.surface2 : "transparent",
                  opacity: inc.status === "已恢复" && !isSel ? 0.72 : 1,
                })}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm + 2, flex: 1 }}>
                  <View
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: 4,
                      backgroundColor: dotColor,
                      flexShrink: 0,
                    }}
                  />
                  <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                      <Text
                        numberOfLines={1}
                        style={{
                          fontSize: font.body,
                          fontWeight: "600",
                          color: t.foreground,
                          flexShrink: 1,
                        }}
                      >
                        {inc.taskTitle} · {inc.reason}
                      </Text>
                      {inc.isAnnotated ? (
                        <View
                          style={{
                            paddingHorizontal: 5,
                            paddingVertical: 1,
                            borderRadius: 4,
                            backgroundColor: t.tint(t.warning),
                          }}
                        >
                          <Text style={{ fontSize: 10, fontWeight: "600", color: t.warning }}>
                            人工核读
                          </Text>
                        </View>
                      ) : null}
                    </View>
                    <Text
                      numberOfLines={1}
                      style={{
                        fontSize: 11,
                        color: t.muted,
                        fontFamily: MONO,
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {spanText} · {tail}
                      {inc.code ? ` · ${inc.code}` : ""}
                    </Text>
                  </View>
                </View>
                <Text style={{ fontSize: font.small, fontWeight: "600", color: stColor, flexShrink: 0 }}>
                  {inc.status}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      )}
    </View>
  );
}

function SchedulesScreenInner({ theme: hostTheme, host, layout, navigation }: PluginScreenProps) {
  const theme = readableSurfaceTheme(hostTheme);
  const t = createUiTokens(theme);
  const toast = useToast();

  const [feed, setFeed] = useState<ScheduleFeedPayload>();
  const [watchGen, setWatchGen] = useState(0);
  const seqCursorRef = useRef<FeedSeqCursor>(createFeedSeqCursor());
  const instanceEpochRef = useRef(0);
  const refreshTokenRef = useRef(0);
  const actionTokenRef = useRef(0);
  const actionPending = useRef(false);
  const submitPending = useRef(false);
  const submitTokenRef = useRef(0);
  const instanceTokenRef = useRef<symbol | null>(null);
  if (instanceTokenRef.current === null) {
    instanceTokenRef.current = Symbol("schedules-screen");
  }
  const instanceToken = instanceTokenRef.current;
  latestActiveScreenHostId = host.id;
  latestActiveScreenInstance = instanceToken;

  const acceptFeed = useCallback((next: ScheduleFeedPayload): boolean => {
    if (!shouldAcceptFeedPayload(seqCursorRef.current, next)) return false;
    const prevInstance = seqCursorRef.current.instanceId;
    const nextCursor = advanceFeedCursor(seqCursorRef.current, next);
    if (prevInstance !== undefined && next.instanceId !== prevInstance) {
      instanceEpochRef.current += 1;
    }
    seqCursorRef.current = nextCursor;
    setFeed(next);
    return true;
  }, []);

  const watchInput = useMemo(() => ({ generation: watchGen }), [watchGen]);
  const subscription = useSubscription(watchSchedules, watchInput, acceptFeed);
  const readNow = useRpc(readSchedules);
  const upsertScript = useRpc(upsertScriptSchedule);
  const toggleScript = useRpc(toggleScriptSchedule);
  const deleteScript = useRpc(deleteScriptSchedule);
  const runScriptNow = useRpc(runScriptScheduleNow);

  const botHostsMap = useBotHosts();
  const upstream = useUpstreamBots(host.id);
  const settings = useSettings(botsSettings);
  const originalFirst = settings.status === "ready" && settings.values.hideSidebarEntry;
  const { choices: hostBots, names: botNameMap } = useMemo(
    () => scheduleBotTargets(botHostsMap.get(host.id)?.bots ?? [], upstream.data, originalFirst),
    [botHostsMap, host.id, upstream.data, originalFirst],
  );

  const [ui, setUi] = useState<ScheduleUiState>(() => createInitialScheduleUiState("live"));
  const [width, setWidth] = useState(layout.compact ? 390 : 1280);
  const [detailOpen, setDetailOpen] = useState(false);
  const [draftOpen, setDraftOpen] = useState(false);
  const [sheetSessionKey, setSheetSessionKey] = useState(0);
  const [editingScriptConfig, setEditingScriptConfig] = useState<ScriptScheduleConfig | null>(null);
  const [scriptSubmitting, setScriptSubmitting] = useState(false);
  const [scriptSubmitError, setScriptSubmitError] = useState<string | null>(null);
  const [scriptBusyAction, setScriptBusyAction] = useState<"toggle" | "run" | "delete" | null>(null);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [outExpanded, setOutExpanded] = useState(false);

  const vm = useMemo(
    () => buildActiveScheduleViewModel(feed, ui.sourceMode),
    [feed, ui.sourceMode],
  );

  const { navGroup, incidentGroup, focusedId, runFilter, search } = ui;
  const board = useMemo(
    () => buildScheduleBoard(vm, { navGroup, incidentGroup, focusedId, runFilter, search }),
    [vm, navGroup, incidentGroup, focusedId, runFilter, search],
  );
  const resolved = useMemo(() => resolveScheduleSelection(vm, ui, board), [vm, ui, board]);
  const isIncidentView = resolved.effectiveNavGroup === "incidents";
  const inspectedId = useRef<string | null>(null);
  inspectedId.current = ui.sourceMode === "live" && !isIncidentView ? resolved.selectedTask?.id ?? null : null;
  const subBroken =
    ui.sourceMode === "live" &&
    (subscription.status === "error" || subscription.status === "closed");

  const isCompact = layout.compact || width < boardSize.splitAt;
  const compactTarget = isCompact ? boardSize.compactTarget : undefined;
  const visibleCount = isIncidentView ? resolved.visibleIncidents.length : resolved.visibleTasks.length;

  const handleLayoutWidth = (nextWidth: number) => {
    setWidth(nextWidth);
    if (!layout.compact && nextWidth >= boardSize.splitAt) setDetailOpen(false);
  };

  const handleChangeSourceMode = (mode: ScheduleSourceMode) => {
    if (mode === ui.sourceMode) return;
    setOutExpanded(false);
    setUi((prev) => switchSourceMode(prev, mode));
    toast.show(mode === "demo" ? "已切换到演示场景（8 任务全规范）" : "已切换到本机实时视图", {
      variant: "info",
    });
  };

  const handleManualRefresh = (resetBaseline = false) => {
    if (refreshing) return;
    setRefreshing(true);
    const reqHostId = host.id;
    const reqToken = ++refreshTokenRef.current;
    const capturedEpoch = instanceEpochRef.current;
    const isStillActive = () =>
      latestActiveScreenInstance === instanceToken &&
      latestActiveScreenHostId === reqHostId &&
      refreshTokenRef.current === reqToken;
    if (subBroken) {
      setWatchGen((prev) => prev + 1);
    }
    void readNow(resetBaseline ? { resetBaseline: true } : {})
      .then((next) => {
        if (!isStillActive()) return;
        if (instanceEpochRef.current !== capturedEpoch) return;
        if (!acceptFeed(next)) return;
        if (ui.sourceMode === "demo") {
          setUi((prev) => switchSourceMode(prev, "live"));
        }
        toast.show(
          next.datasetKind === "stale"
            ? next.lastTrustedAsOf
              ? "刷新受阻，已保留最后可信快照"
              : "刷新受阻，尚无历史可信快照"
            : resetBaseline
              ? "已重建内存基线并刷新快照"
              : "已刷新本机定时任务快照",
          { variant: next.datasetKind === "stale" ? "warning" : "success" },
        );
      })
      .catch(() => {
        if (!isStillActive() || instanceEpochRef.current !== capturedEpoch) return;
        toast.error("读取本机定时任务失败，请稍后重试。");
      })
      .finally(() => {
        if (isStillActive()) {
          setRefreshing(false);
        }
      });
  };

  const handleSelectTask = (task: ScheduleTaskViewModel) => {
    setUi((prev) => selectTaskRow(prev, task));
    if (isCompact) setDetailOpen(true);
  };

  const handleSelectSlot = (taskId: string, slotKey: string, attempt: number | null = null) => {
    const slot = vm.taskMap.get(taskId)?.slots.find((s) => s.slotKey === slotKey);
    setUi((prev) => {
      const keepFilter = slot && runCategory(slot.kind) === prev.runFilter;
      return selectTaskSlot(keepFilter ? prev : { ...prev, runFilter: null }, taskId, slotKey, attempt);
    });
    if (isCompact) setDetailOpen(true);
  };

  const handleSelectIncident = (inc: ScheduleIncident) => {
    setUi((prev) => selectIncidentRow(prev, inc.id));
    if (isCompact) setDetailOpen(true);
  };

  const handleLocateIncident = (
    incidentId: string,
    taskId: string,
    slotKey: string | null,
    attempt: number | null,
  ) => {
    setUi((prev) => locateFromIncident(prev, incidentId, taskId, slotKey, attempt));
    setOutExpanded(true);
    if (isCompact) {
      setDetailOpen(true);
      const targetTitle = vm.taskMap.get(taskId)?.raw.title;
      if (targetTitle) {
        toast.show(`已定位到「${targetTitle}」`, { variant: "info" });
      }
    }
  };

  const handleOpenNewSheet = () => {
    submitTokenRef.current += 1;
    setScriptSubmitting(false);
    setEditingScriptConfig(null);
    setScriptSubmitError(null);
    setSheetSessionKey((prev) => prev + 1);
    setDraftOpen(true);
  };

  const handleOpenEditScript = (config: ScriptScheduleConfig) => {
    submitTokenRef.current += 1;
    setScriptSubmitting(false);
    setEditingScriptConfig(config);
    setScriptSubmitError(null);
    setSheetSessionKey((prev) => prev + 1);
    setDraftOpen(true);
  };

  const handleSubmitScript = (input: ScriptScheduleUpsertInput) => {
    if (submitPending.current) return;
    submitPending.current = true;
    setScriptSubmitting(true);
    setScriptSubmitError(null);
    const reqHostId = host.id;
    const capturedEpoch = instanceEpochRef.current;
    const reqToken = ++submitTokenRef.current;
    const isStillActive = () =>
      latestActiveScreenInstance === instanceToken &&
      latestActiveScreenHostId === reqHostId &&
      instanceEpochRef.current === capturedEpoch &&
      submitTokenRef.current === reqToken;

    void upsertScript(input)
      .then((res) => {
        if (!isStillActive()) return;
        acceptFeed(res.feed);
        setDraftOpen(false);
        setEditingScriptConfig(null);
        setUi((prev) => ({
          ...createInitialScheduleUiState("live"),
          centerMode: prev.centerMode,
          focusedId: res.config.id,
          selection: { taskId: res.config.id, slotKey: null, attempt: null },
        }));
        if (isCompact) setDetailOpen(true);
        toast.show(`已保存脚本定时「${res.config.title}」`, { variant: "success" });
      })
      .catch((err) => {
        if (!isStillActive()) return;
        const msg = err instanceof Error ? err.message : "保存脚本定时失败，请检查配置。";
        setScriptSubmitError(msg);
      })
      .finally(() => {
        if (
          latestActiveScreenInstance === instanceToken &&
          latestActiveScreenHostId === reqHostId &&
          submitTokenRef.current === reqToken
        ) {
          submitPending.current = false;
          setScriptSubmitting(false);
        }
      });
  };

  const handleToggleScriptPlan = (id: string, nextPlan: ScriptSchedulePlan) => {
    if (actionPending.current || inspectedId.current !== id) return;
    actionPending.current = true;
    setScriptBusyAction("toggle");
    const reqHostId = host.id;
    const capturedEpoch = instanceEpochRef.current;
    const reqToken = ++actionTokenRef.current;
    const isStillActive = () =>
      latestActiveScreenInstance === instanceToken &&
      latestActiveScreenHostId === reqHostId &&
      instanceEpochRef.current === capturedEpoch &&
      actionTokenRef.current === reqToken;

    void toggleScript({ id, plan: nextPlan })
      .then((res) => {
        if (!isStillActive()) return;
        acceptFeed(res.feed);
        toast.show(nextPlan === "active" ? "已启用脚本定时" : "已暂停脚本定时", {
          variant: "success",
        });
      })
      .catch((err) => {
        if (!isStillActive()) return;
        toast.error(err instanceof Error ? err.message : "切换状态失败，请重试。");
      })
      .finally(() => {
        if (
          latestActiveScreenInstance === instanceToken &&
          latestActiveScreenHostId === reqHostId &&
          actionTokenRef.current === reqToken
        ) {
          actionPending.current = false;
          setScriptBusyAction(null);
        }
      });
  };

  const handleRunScriptNow = (id: string) => {
    if (actionPending.current || inspectedId.current !== id) return;
    actionPending.current = true;
    setScriptBusyAction("run");
    const reqHostId = host.id;
    const capturedEpoch = instanceEpochRef.current;
    const reqToken = ++actionTokenRef.current;
    const isStillActive = () =>
      latestActiveScreenInstance === instanceToken &&
      latestActiveScreenHostId === reqHostId &&
      instanceEpochRef.current === capturedEpoch &&
      actionTokenRef.current === reqToken;

    void runScriptNow({ id, suppressEscalation: true })
      .then((res) => {
        if (!isStillActive()) return;
        acceptFeed(res.feed);
        if (inspectedId.current === id) {
          setUi((prev) => prev === ui
            ? selectTaskSlot({ ...prev, runFilter: null }, id, `run:${res.run.id}`, res.run.attempt)
            : prev);
        }
        toast.show(`试跑完成：${lookupLabel(STATE_LABELS, res.run.state)}`, {
          variant: res.run.state === "succeeded" ? "success" : "warning",
        });
      })
      .catch((err) => {
        if (!isStillActive()) return;
        toast.error(err instanceof Error ? err.message : "试跑失败，请稍后重试。");
      })
      .finally(() => {
        if (
          latestActiveScreenInstance === instanceToken &&
          latestActiveScreenHostId === reqHostId &&
          actionTokenRef.current === reqToken
        ) {
          actionPending.current = false;
          setScriptBusyAction(null);
        }
      });
  };

  const handleDeleteScript = (id: string) => {
    if (actionPending.current || inspectedId.current !== id) return;
    actionPending.current = true;
    setScriptBusyAction("delete");
    const reqHostId = host.id;
    const capturedEpoch = instanceEpochRef.current;
    const reqToken = ++actionTokenRef.current;
    const isStillActive = () =>
      latestActiveScreenInstance === instanceToken &&
      latestActiveScreenHostId === reqHostId &&
      instanceEpochRef.current === capturedEpoch &&
      actionTokenRef.current === reqToken;

    void deleteScript({ id })
      .then((res) => {
        if (!isStillActive()) return;
        acceptFeed(res.feed);
        if (inspectedId.current === id) setDetailOpen(false);
        setUi((prev) => prev.focusedId === id || prev.selection?.taskId === id
          ? { ...prev, focusedId: null, selection: null, fromIncidentId: null, histPage: 0, histOnlyFail: false }
          : prev);
        toast.show("已删除脚本定时", { variant: "success" });
      })
      .catch((err) => {
        if (!isStillActive()) return;
        toast.error(err instanceof Error ? err.message : "删除失败，请重试。");
      })
      .finally(() => {
        if (
          latestActiveScreenInstance === instanceToken &&
          latestActiveScreenHostId === reqHostId &&
          actionTokenRef.current === reqToken
        ) {
          actionPending.current = false;
          setScriptBusyAction(null);
        }
      });
  };

  const handleOpenEscalatedAgent = (agentId: string) => {
    if (navigation?.openAgent) {
      navigation.openAgent({ agentId, serverId: host.id });
    } else {
      toast.show("当前宿主暂不支持直接打开会话", { variant: "info" });
    }
  };

  const filterActive = hasActiveScheduleFilter(ui, resolved.effectiveNavGroup);
  const loadingLive = ui.sourceMode === "live" && !feed && !subBroken;
  const skippedCount = vm.skippedFiles ?? 0;
  const canResetBaseline =
    vm.datasetKind === "stale" &&
    !subBroken &&
    skippedCount === 0 &&
    vm.lastTrustedAsOf !== null;

  const hasWarnings = subBroken || vm.datasetKind === "stale" || skippedCount > 0 ||
    !!vm.scriptError || !!vm.mergedTruncatedCount;
  const refreshError = vm.error || "本机定时任务刷新中断";
  const staleNoticeText = subBroken
    ? "本机定时任务实时订阅连接已中断，请点击立即刷新重连。"
    : vm.lastTrustedAsOf
      ? skippedCount > 0
        ? `${refreshError}（已保留最后可信采集时间：${fmtSGT(vm.lastTrustedAsOf, "full")}；存在损坏或超限文件，请修复后再刷新）`
        : `${refreshError}（已保留最后可信采集时间：${fmtSGT(vm.lastTrustedAsOf, "full")}；若已确认删除旧任务，可重建内存基线并放弃旧任务历史保护）`
      : skippedCount > 0
        ? `${refreshError}（尚无历史可信快照；存在损坏或超限文件，请修复后再刷新）`
        : `${refreshError}（尚无历史可信快照）`;

  const renderEmptyCenter = () => {
    if (loadingLive) {
      return (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: space.xl }}>
          <Text style={{ fontSize: font.small, color: t.muted }}>正在读取 {host.label} 的定时任务目录…</Text>
        </View>
      );
    }
    if (!isIncidentView && vm.counts.all === 0 && !filterActive) {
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
          <Icon name="CalendarClock" size={32} color={t.muted} />
          <Text style={{ fontSize: font.title, fontWeight: "600", color: t.foreground }}>
            当前本机暂无定时任务
          </Text>
          <Text
            style={{
              fontSize: font.small,
              color: t.muted,
              textAlign: "center",
              maxWidth: 320,
              lineHeight: 20,
            }}
          >
            未在 {vm.sourceDirLabel ?? "~/.paseo/schedules"} 发现调度记录。可切换内置 8 任务演示场景对照规范，或使用右上角新建暂停草稿。
          </Text>
          <View style={row}>
            <Button
              theme={theme}
              size="sm"
              minTargetSize={compactTarget}
              label="切换演示场景 (8 任务)"
              onPress={() => handleChangeSourceMode("demo")}
            />
            <Button
              theme={theme}
              size="sm"
              minTargetSize={compactTarget}
              icon="RefreshCw"
              label="立即刷新"
              busy={refreshing}
              onPress={() => handleManualRefresh(false)}
            />
          </View>
        </View>
      );
    }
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
        <Text style={{ fontSize: font.small, color: t.muted }}>
          {visibleCount ? "暂无运行记录" : "当前筛选条件下没有匹配的任务或轮次"}
        </Text>
        {filterActive ? (
          <Button
            theme={theme}
            size="sm"
            minTargetSize={compactTarget}
            label="重置筛选"
            onPress={() => setUi((prev) => resetScheduleFilters(prev))}
          />
        ) : null}
      </View>
    );
  };

  const scriptTasks = ui.sourceMode === "live" ? feed?.scriptTasks : undefined;
  const scriptMeta = resolved.selectedTask?.raw.source === SCRIPT_SCHEDULE_SOURCE
    ? scriptTasks?.[resolved.selectedTask.id] : undefined;
  const activeScriptMeta = scriptMeta?.config.id === resolved.selectedTask?.id ? scriptMeta : undefined;

  const inspectorNode = (
    <ScheduleInspector
      key={isIncidentView ? "incidents" : resolved.selectedTask?.id}
      theme={theme}
      vm={vm}
      ui={ui}
      isIncidentView={isIncidentView}
      selectedTask={resolved.selectedTask}
      selectedSlot={resolved.selectedSlot}
      selectedRun={resolved.selectedRun}
      selectedIncident={resolved.selectedIncident}
      scriptMeta={activeScriptMeta}
      botNameMap={botNameMap}
      scriptBusyAction={scriptBusyAction}
      compact={isCompact}
      onStepSlot={(slotKey, attempt) => {
        if (!resolved.selectedTask) return;
        handleSelectSlot(resolved.selectedTask.id, slotKey, attempt);
      }}
      onPickAttempt={(attempt) => {
        if (!resolved.selectedTask) return;
        setUi((prev) =>
          selectTaskSlot(
            prev,
            resolved.selectedTask!.id,
            resolved.selectedSlot?.slotKey ?? null,
            attempt,
          ),
        );
      }}
      onToggleHistOpen={() => setUi((prev) => ({ ...prev, histOpen: !prev.histOpen }))}
      onTogglePolicyOpen={() => setUi((prev) => ({ ...prev, policyOpen: !prev.policyOpen }))}
      onToggleHistOnlyFail={() =>
        setUi((prev) => ({ ...prev, histOnlyFail: !prev.histOnlyFail, histPage: 0 }))
      }
      onChangeHistPage={(delta, totalPages) =>
        setUi((prev) => changeHistoryPage(prev, delta, totalPages))
      }
      onLocateIncident={handleLocateIncident}
      onReturnToIncidents={() => {
        setDetailOpen(false);
        setUi((prev) => returnToIncidents(prev));
      }}
      onToggleScriptPlan={handleToggleScriptPlan}
      onRunScriptNow={handleRunScriptNow}
      onEditScript={handleOpenEditScript}
      onDeleteScript={handleDeleteScript}
      onOpenEscalatedAgent={handleOpenEscalatedAgent}
    />
  );

  const detail = isCompact && detailOpen && (isIncidentView ? resolved.selectedIncident : resolved.selectedTask);
  const sync = refreshing ? "同步中" : subBroken ? "连接中断" : vm.datasetKind === "stale" ? "刷新中断"
    : loadingLive ? "读取中" : ui.sourceMode === "demo" ? "演示" : "已同步";
  const chrome = { theme, t, board, ui, setUi, compact: isCompact };

  return (
    <View style={{ flex: 1, minHeight: 0, minWidth: 0, backgroundColor: t.surface0 }}
      onLayout={(event) => handleLayoutWidth(event.nativeEvent.layout.width)}>
      {detail ? <>
        <View style={{ ...row, paddingHorizontal: space.sm, borderBottomWidth: stroke.thin, borderColor: t.border }}>
          <Button theme={theme} variant="ghost" icon="ArrowLeft" label="返回列表"
            minTargetSize={compactTarget} onPress={() => setDetailOpen(false)} />
          <Text numberOfLines={1} style={{ flex: 1, fontSize: font.body, color: t.foreground }}>
            {isIncidentView ? "异常详情" : resolved.selectedTask?.raw.title}
          </Text>
        </View>
        {inspectorNode}
      </> : <>
        <Toolbar key={`toolbar:${ui.sourceMode}`} {...chrome} sync={sync} refreshing={refreshing} hostLabel={host.label}
          onRefresh={() => handleManualRefresh(false)} onNew={handleOpenNewSheet}
          onRules={() => setRulesOpen(true)} onSource={handleChangeSourceMode} />
        <ChipBar {...chrome} />
        <ScheduleStrip key={`strip:${ui.sourceMode}`} t={t} board={board} compact={isCompact} width={width} asOf={vm.asOf}
          onFocus={(id) => setUi((prev) => ({
            ...prev, focusedId: id, fromIncidentId: null, selectedIncidentId: null,
            selection: id ? { taskId: id, slotKey: null, attempt: null } : null,
            histPage: 0, histOnlyFail: false,
          }))} />
        {isCompact && board.focused && !isIncidentView && <Button theme={theme}
          label="任务详情" size="sm" minTargetSize={compactTarget} icon="PanelRight"
          disabled={!resolved.selectedTask} onPress={() => setDetailOpen(true)} />}
        {hasWarnings && <ScrollView style={{ flexGrow: 0, maxHeight: "25%" }}>
          {subBroken || vm.datasetKind === "stale" ? (
            <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}>
              <Notice theme={theme} tone="danger" message={staleNoticeText}>
                <Button
                  theme={theme}
                  size="sm"
                  minTargetSize={compactTarget}
                  label="立即刷新"
                  onPress={() => handleManualRefresh(false)}
                />
                {canResetBaseline ? (
                  <Button
                    theme={theme}
                    size="sm"
                    minTargetSize={compactTarget}
                    label="重建内存基线"
                    accessibilityLabel="重建内存基线：重新核对目录并放弃旧任务历史保护"
                    onPress={() => handleManualRefresh(true)}
                  />
                ) : null}
              </Notice>
            </View>
          ) : null}

          {vm.skippedFiles && vm.skippedFiles > 0 ? (
            <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}>
              <Notice
                theme={theme}
                tone="warning"
                message={`扫描本机目录时已跳过 ${vm.skippedFiles} 份损坏或超限文件，其余合法记录已正常展示。`}
              />
            </View>
          ) : null}

          {vm.scriptError ? (
            <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}>
              <Notice theme={theme} tone="danger" message={`本地脚本配置异常：${vm.scriptError}`} />
            </View>
          ) : null}

          {vm.mergedTruncatedCount && vm.mergedTruncatedCount > 0 ? (
            <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}>
              <Notice
                theme={theme}
                tone="warning"
                message={`合并后的任务总数超出 500 条上限，已截断 ${vm.mergedTruncatedCount} 条记录。`}
              />
            </View>
          ) : null}
        </ScrollView>}

        {!isIncidentView && ui.fromIncidentId ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: space.md,
              paddingVertical: space.xs,
              backgroundColor: t.accentSoft,
              borderBottomWidth: stroke.thin,
              borderColor: t.border,
            }}
          >
            <Button
              theme={theme}
              size="sm"
              variant="ghost"
              icon="ArrowLeft"
              minTargetSize={compactTarget}
              label="返回异常事件"
              onPress={() => setUi((prev) => returnToIncidents(prev))}
            />
            <Text style={{ fontSize: 11, color: t.muted }}>已从异常档案定位到该轮</Text>
          </View>
        ) : null}

        <View style={{ flex: 1, flexDirection: "row", minHeight: 0 }}>
          <View style={isCompact ? { flex: 1, minWidth: 0 } : {
            width: Math.min(boardSize.list, width - 340), minHeight: 0,
          }}>
            {isIncidentView ? (
              <IncidentsCenter
                theme={theme}
                t={t}
                vm={vm}
                incScope={ui.incScope}
                scopedIncidents={board.incidents}
                incidents={resolved.visibleIncidents}
                selectedIncidentId={resolved.selectedIncident?.id ?? null}
                compact={isCompact}
                filterActive={filterActive}
                onChangeScope={(incScope) => setUi((prev) => ({ ...prev, incScope }))}
                onSelectIncident={handleSelectIncident}
                onResetFilters={() => setUi((prev) => resetScheduleFilters(prev))}
              />
            ) : visibleCount === 0 ? (
              renderEmptyCenter()
            ) : ui.centerMode === "timeline" ? (
              <TimelineCenter
                t={t}
                vm={vm}
                visibleTasks={resolved.visibleTasks}
                runFilter={runFilter}
                selectedTaskId={resolved.selectedTask?.id ?? null}
                selectedSlotKey={resolved.selectedSlot?.slotKey ?? null}
                compact={isCompact}
                outExpanded={outExpanded}
                onToggleOutExpanded={() => setOutExpanded((prev) => !prev)}
                onSelectTask={handleSelectTask}
                onSelectSlot={handleSelectSlot}
              />
            ) : (
              board.rows.length ? <RunFeed theme={theme} t={t} rows={board.rows} asOf={vm.asOf}
                taskId={resolved.selectedTask?.id} slotKey={resolved.selectedSlot?.slotKey}
                scripts={scriptTasks}
                onSelect={handleSelectSlot} /> : renderEmptyCenter()
            )}
            {ui.centerMode === "timeline" && !isIncidentView && <LegendBar t={t}
              summaryText={`${visibleCount} 项任务`} hostLabel={host.label}
              modeNote={ui.sourceMode === "demo" ? "演示视图" : "实时"} />}
          </View>
          {!isCompact && <View style={{ flex: 1, minWidth: 0 }}>{inspectorNode}</View>}
        </View>
      </>}
      <DraftSheetModal
        key={sheetSessionKey}
        theme={theme}
        open={draftOpen}
        compact={isCompact}
        editingConfig={editingScriptConfig}
        availableBots={hostBots}
        submitting={scriptSubmitting}
        submitError={scriptSubmitError}
        onSubmitScript={handleSubmitScript}
        onClose={() => {
          if (submitPending.current) return;
          submitTokenRef.current += 1;
          setScriptSubmitting(false);
          setDraftOpen(false);
          setEditingScriptConfig(null);
          setScriptSubmitError(null);
        }}
      />

      <RulesQuickModal theme={theme} open={rulesOpen} onClose={() => setRulesOpen(false)} />
    </View>
  );
}

export function SchedulesScreen(props: PluginScreenProps) {
  return <SchedulesScreenInner key={props.host.id} {...props} />;
}
