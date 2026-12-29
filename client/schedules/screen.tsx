import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, useSubscription, type PluginScreenProps } from "@getpaseo/plugin/client";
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
  PLAN_LABELS,
  SOURCE_LABELS,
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
import { useBotHosts } from "../bots/store";
import { Button, Notice, SearchField, row } from "../ui/primitives";
import {
  createUiTokens,
  font,
  radius,
  readableSurfaceTheme,
  space,
  stroke,
} from "../ui/tokens";
import { DraftSheetModal } from "./draft-sheet";
import { ScheduleInspector } from "./inspector";
import {
  advanceFeedCursor,
  buildActiveScheduleViewModel,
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
  returnToIncidents,
  selectIncidentRow,
  selectTaskRow,
  selectTaskSlot,
  shouldAcceptFeedPayload,
  slotToneColor,
  switchSourceMode,
  type FeedSeqCursor,
  type ScheduleCenterMode,
  type ScheduleIncidentScope,
  type ScheduleNavGroup,
  type ScheduleSourceMode,
  type ScheduleUiState,
  type ScheduleUiTokens,
} from "./model";
import { SourceListPane } from "./sidebar";

export { SchedulesSidebarItem } from "./sidebar";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

const CENTER_MODES: readonly (readonly [ScheduleCenterMode, string])[] = [
  ["list", "列表"],
  ["timeline", "时刻"],
];

const INCIDENT_SCOPES: readonly ScheduleIncidentScope[] = ["全部", "待核对", "观察中", "已恢复"];

let latestActiveScreenHostId: string | null = null;
let latestActiveScreenInstance: symbol | null = null;

function navGroupTitle(group: ScheduleNavGroup): string {
  if (group === "all") return "全部任务";
  if (group === "attention") return "需关注";
  if (group === "incidents") return "异常事件";
  if (group === "healthy") return "运行正常";
  if (group.startsWith("source:")) return lookupLabel(SOURCE_LABELS, group.slice(7));
  return "全部任务";
}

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

function TaskListRow({
  t,
  vm,
  task,
  selected,
  selectedSlotKey,
  compact,
  onSelectRow,
  onSelectSlot,
}: {
  t: ScheduleUiTokens;
  vm: ScheduleViewModel;
  task: ScheduleTaskViewModel;
  selected: boolean;
  selectedSlotKey: string | null;
  compact: boolean;
  onSelectRow(): void;
  onSelectSlot(slotKey: string): void;
}) {
  const nextInfo = formatTaskNextLabel(task, vm.asOf);
  const stripCap = 10;
  const padCount = Math.max(0, stripCap - task.recentStrip.length);
  const diagColor =
    task.diagEmphasis === "bad"
      ? t.danger
      : task.diagEmphasis === "warn"
        ? t.warning
        : t.muted;

  const quietTag =
    task.raw.plan !== "active"
      ? lookupLabel(PLAN_LABELS, task.raw.plan)
      : task.raw.source === SCRIPT_SCHEDULE_SOURCE
        ? "脚本"
        : task.raw.policy?.access === "write"
          ? "外部写入"
          : null;

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.md,
        minHeight: 54,
        paddingHorizontal: space.md,
        paddingVertical: space.xs + 2,
        borderBottomWidth: stroke.thin,
        borderColor: t.border,
        backgroundColor: selected ? t.accentSoft : "transparent",
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${task.raw.title} ${task.cadenceLabel} ${task.shortDiag}`}
        accessibilityState={{ selected }}
        onPress={onSelectRow}
        style={({ pressed }) => ({
          flex: 1,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm + 2,
          minHeight: compact ? 44 : 38,
          opacity: pressed ? 0.72 : 1,
        })}
      >
        <View
          style={{
            width: 8,
            height: 8,
            borderRadius: 4,
            backgroundColor: dotToneColor(t, task.dotTone),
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
              {task.raw.title}
            </Text>
            {quietTag ? (
              <View
                style={{
                  paddingHorizontal: 5,
                  paddingVertical: 1,
                  borderRadius: 4,
                  backgroundColor:
                    quietTag === "外部写入" ? t.tint(t.warning) : t.surface2,
                }}
              >
                <Text
                  style={{
                    fontSize: 10,
                    fontWeight: "600",
                    color: quietTag === "外部写入" ? t.warning : t.muted,
                  }}
                >
                  {quietTag}
                </Text>
              </View>
            ) : null}
          </View>
          <Text numberOfLines={1} style={{ fontSize: font.small, color: t.muted }}>
            <Text>{task.cadenceLabel} · </Text>
            <Text style={{ color: diagColor }}>{task.shortDiag}</Text>
          </Text>
        </View>
      </Pressable>

      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 3,
          flexShrink: 0,
        }}
      >
        {Array.from({ length: padCount }, (_, idx) => (
          <View
            key={`pad:${idx}`}
            style={{
              width: 6,
              height: 16,
              borderRadius: 3,
              backgroundColor: t.surface2,
              opacity: 0.45,
            }}
          />
        ))}
        {task.recentStrip.map((slot) => {
          const active = selected && slot.slotKey === selectedSlotKey;
          const barColor = slotToneColor(t, slot.kind);
          if (compact) {
            return (
              <View
                key={slot.slotKey}
                style={{
                  width: 6,
                  height: active ? 20 : 16,
                  borderRadius: 3,
                  backgroundColor: barColor,
                  borderWidth: active ? stroke.thin : stroke.none,
                  borderColor: t.accent,
                }}
              />
            );
          }
          return (
            <Pressable
              key={slot.slotKey}
              accessibilityRole="button"
              accessibilityLabel={`${task.raw.title} ${fmtSGT(slot.at, "mdhm")}`}
              accessibilityState={{ selected: active }}
              hitSlop={{ top: 8, bottom: 8, left: 2, right: 2 }}
              onPress={() => onSelectSlot(slot.slotKey)}
              style={({ pressed }) => ({
                width: 8,
                height: 24,
                alignItems: "center",
                justifyContent: "center",
                opacity: pressed ? 0.65 : 1,
              })}
            >
              <View
                style={{
                  width: 6,
                  height: active ? 20 : 16,
                  borderRadius: 3,
                  backgroundColor: barColor,
                  borderWidth: active ? stroke.thin : stroke.none,
                  borderColor: t.foreground,
                }}
              />
            </Pressable>
          );
        })}
      </View>

      <Text
        numberOfLines={1}
        style={{
          width: 62,
          textAlign: "right",
          fontSize: font.small,
          color: nextInfo.isWarn ? t.warning : t.muted,
          fontFamily: MONO,
          fontVariant: ["tabular-nums"],
          flexShrink: 0,
        }}
      >
        {nextInfo.label}
      </Text>
    </View>
  );
}

function TimelineCenter({
  t,
  vm,
  visibleTasks,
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
              const byAt = groupSlotsByTimestamp(task.slots);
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
                              color: mutedSq ? t.muted : t.accentForeground,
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
              ? vm.incidents.length
              : vm.incidents.filter((inc) => inc.status === scope).length;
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
  const hostBots = useMemo(
    () => (botHostsMap.get(host.id)?.bots ?? []).map((b) => ({ id: b.id, name: b.name })),
    [botHostsMap, host.id],
  );
  const botNameMap = useMemo(
    () => new Map(hostBots.map((b) => [b.id, b.name])),
    [hostBots],
  );

  const [ui, setUi] = useState<ScheduleUiState>(() => createInitialScheduleUiState("live"));
  const [width, setWidth] = useState(layout.compact ? 390 : 1280);
  const [sidebarDocked, setSidebarDocked] = useState(true);
  const [inspectorDocked, setInspectorDocked] = useState(true);
  const [sidebarSheetOpen, setSidebarSheetOpen] = useState(false);
  const [inspectorSheetOpen, setInspectorSheetOpen] = useState(false);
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

  const resolved = useMemo(() => resolveScheduleSelection(vm, ui), [vm, ui]);
  const isIncidentView = resolved.effectiveNavGroup === "incidents";
  const subBroken =
    ui.sourceMode === "live" &&
    (subscription.status === "error" || subscription.status === "closed");

  const isWide = !layout.compact && width >= 1040;
  const isMedium = !layout.compact && width >= 760 && width < 1040;
  const isCompact = layout.compact || width < 760;
  const compactTarget = isCompact ? 44 : undefined;

  const showDockedSidebar = (isWide || isMedium) && sidebarDocked;
  const showDockedInspector = isWide && inspectorDocked;

  const visibleCount = isIncidentView
    ? resolved.visibleIncidents.length
    : resolved.visibleTasks.length;

  const handleLayoutWidth = (nextWidth: number) => {
    setWidth(nextWidth);
    if (!layout.compact && nextWidth >= 1040) {
      setSidebarSheetOpen(false);
      setInspectorSheetOpen(false);
    } else if (!layout.compact && nextWidth >= 760) {
      setSidebarSheetOpen(false);
    }
  };

  const handleChangeSourceMode = (mode: ScheduleSourceMode) => {
    if (mode === ui.sourceMode) return;
    setOutExpanded(false);
    setUi((prev) => switchSourceMode(prev, mode));
    toast.show(mode === "demo" ? "已切换到演示场景（8 任务全规范）" : "已切换到本机实时只读视图", {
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
      seqCursorRef.current = {
        instanceId: seqCursorRef.current.instanceId,
        seq: -1,
        retiredInstanceIds: seqCursorRef.current.retiredInstanceIds,
      };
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

  const handleToggleSidebar = () => {
    if (isCompact) {
      setSidebarSheetOpen((prev) => !prev);
      setInspectorSheetOpen(false);
    } else {
      setSidebarDocked((prev) => !prev);
    }
  };

  const handleToggleInspector = () => {
    if (isWide) {
      setInspectorDocked((prev) => !prev);
    } else {
      setInspectorSheetOpen((prev) => !prev);
      setSidebarSheetOpen(false);
    }
  };

  const handleSelectTask = (task: ScheduleTaskViewModel) => {
    setUi((prev) => selectTaskRow(prev, task));
    if (!isWide) setInspectorSheetOpen(true);
  };

  const handleSelectSlot = (taskId: string, slotKey: string) => {
    setUi((prev) => selectTaskSlot(prev, taskId, slotKey, null));
    if (!isWide) setInspectorSheetOpen(true);
  };

  const handleSelectIncident = (inc: ScheduleIncident) => {
    setUi((prev) => selectIncidentRow(prev, inc.id));
    if (!isWide) setInspectorSheetOpen(true);
  };

  const handleLocateIncident = (
    incidentId: string,
    taskId: string,
    slotKey: string | null,
    attempt: number | null,
  ) => {
    setUi((prev) => locateFromIncident(prev, incidentId, taskId, slotKey, attempt));
    setOutExpanded(true);
    if (!isWide) {
      setInspectorSheetOpen(true);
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
    if (scriptSubmitting) return;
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
          ...prev,
          sourceMode: "live",
          navGroup: "all",
          selection: { taskId: res.config.id, slotKey: null, attempt: null },
        }));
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
          setScriptSubmitting(false);
        }
      });
  };

  const handleToggleScriptPlan = (id: string, nextPlan: ScriptSchedulePlan) => {
    if (scriptBusyAction) return;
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
          setScriptBusyAction(null);
        }
      });
  };

  const handleRunScriptNow = (id: string) => {
    if (scriptBusyAction) return;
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
        setUi((prev) => selectTaskSlot(prev, id, `run:${res.run.id}`, res.run.attempt));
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
          setScriptBusyAction(null);
        }
      });
  };

  const handleDeleteScript = (id: string) => {
    if (scriptBusyAction) return;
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
        if (!isWide) setInspectorSheetOpen(false);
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

  const staleNoticeText = subBroken
    ? "本机定时任务实时订阅连接已中断，请点击立即刷新重连。"
    : vm.lastTrustedAsOf
      ? skippedCount > 0
        ? `${vm.error}（已保留最后可信采集时间：${fmtSGT(vm.lastTrustedAsOf, "full")}；存在损坏或超限文件，请修复后再刷新）`
        : `${vm.error}（已保留最后可信采集时间：${fmtSGT(vm.lastTrustedAsOf, "full")}；若已确认删除旧任务，可重建内存基线并放弃旧任务历史保护）`
      : skippedCount > 0
        ? `${vm.error}（尚无历史可信快照；存在损坏或超限文件，请修复后再刷新）`
        : `${vm.error}（尚无历史可信快照）`;

  const renderEmptyCenter = () => {
    if (loadingLive) {
      return (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: space.xl }}>
          <Text style={{ fontSize: font.small, color: t.muted }}>正在读取本机定时任务目录…</Text>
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
              variant="primary"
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
          当前筛选条件下没有匹配的任务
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

  const activeScriptMeta =
    ui.sourceMode === "live" && resolved.selectedTask
      ? feed?.scriptTasks?.[resolved.selectedTask.id]
      : undefined;

  const inspectorNode = (
    <ScheduleInspector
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
      compact={!isWide}
      onStepSlot={(slotKey, attempt) => {
        if (!resolved.selectedTask) return;
        setUi((prev) => selectTaskSlot(prev, resolved.selectedTask!.id, slotKey, attempt ?? null));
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
      onReturnToIncidents={() => setUi((prev) => returnToIncidents(prev))}
      onToggleScriptPlan={handleToggleScriptPlan}
      onRunScriptNow={handleRunScriptNow}
      onEditScript={handleOpenEditScript}
      onDeleteScript={handleDeleteScript}
      onOpenEscalatedAgent={handleOpenEscalatedAgent}
    />
  );

  return (
    <View
      style={{ flex: 1, backgroundColor: t.surface0 }}
      onLayout={(event) => handleLayoutWidth(event.nativeEvent.layout.width)}
    >
      <View
        style={{
          minHeight: 52,
          paddingHorizontal: space.md,
          paddingVertical: space.xs,
          borderBottomWidth: stroke.thin,
          borderColor: t.border,
          backgroundColor: t.surface1,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: space.sm,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Button
            theme={theme}
            size="sm"
            variant="ghost"
            label=""
            icon="PanelLeft"
            minTargetSize={compactTarget}
            selected={isCompact ? sidebarSheetOpen : showDockedSidebar}
            accessibilityLabel="切换侧边源列表"
            onPress={handleToggleSidebar}
          />
          <Text style={{ fontSize: font.body + 1, fontWeight: "700", color: t.foreground }}>
            {navGroupTitle(resolved.effectiveNavGroup)}
          </Text>
          <Text
            style={{
              fontSize: font.small,
              color: t.muted,
              fontFamily: MONO,
              fontVariant: ["tabular-nums"],
            }}
          >
            {visibleCount}
          </Text>
          {vm.datasetKind === "stale" || subBroken ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 6,
                paddingVertical: 2,
                borderRadius: radius.small,
                backgroundColor: t.tint(t.danger),
              }}
            >
              <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: t.danger }} />
              <Text style={{ fontSize: 11, fontWeight: "600", color: t.danger }}>
                {subBroken ? "连接中断" : "刷新中断"}
              </Text>
            </View>
          ) : null}
        </View>

        {!isIncidentView ? (
          <View
            style={{
              ...row,
              gap: space.xs,
              backgroundColor: t.surface2,
              borderRadius: radius.medium,
              padding: 2,
            }}
          >
            {CENTER_MODES.map(([mode, label]) => (
              <Button
                key={mode}
                theme={theme}
                size="sm"
                variant="ghost"
                minTargetSize={compactTarget}
                label={label}
                selected={ui.centerMode === mode}
                onPress={() => setUi((prev) => ({ ...prev, centerMode: mode }))}
              />
            ))}
          </View>
        ) : null}

        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
          {!isCompact ? (
            <View style={{ width: isWide ? 200 : 156 }}>
              <SearchField
                theme={theme}
                value={ui.search}
                onChangeText={(search) => setUi((prev) => ({ ...prev, search }))}
                placeholder="搜索任务、原因码"
              />
            </View>
          ) : null}
          <Button
            theme={theme}
            size="sm"
            variant="ghost"
            label=""
            icon="RefreshCw"
            minTargetSize={compactTarget}
            busy={refreshing}
            showBusyIndicator
            accessibilityLabel="立即刷新本机定时任务"
            onPress={() => handleManualRefresh(false)}
          />
          <Button
            theme={theme}
            size="sm"
            variant="primary"
            label={isCompact ? "" : "新建"}
            icon="Plus"
            minTargetSize={compactTarget}
            accessibilityLabel="新建脚本定时或规范草稿"
            onPress={handleOpenNewSheet}
          />
          <Button
            theme={theme}
            size="sm"
            variant="ghost"
            label=""
            icon="HelpCircle"
            minTargetSize={compactTarget}
            accessibilityLabel="判定规则速查"
            onPress={() => setRulesOpen(true)}
          />
          <Button
            theme={theme}
            size="sm"
            variant="ghost"
            label=""
            icon="PanelRight"
            minTargetSize={compactTarget}
            selected={isWide ? showDockedInspector : inspectorSheetOpen}
            accessibilityLabel="切换检视器"
            onPress={handleToggleInspector}
          />
        </View>
      </View>

      {isCompact ? (
        <View
          style={{
            paddingHorizontal: space.md,
            paddingVertical: space.xs,
            borderBottomWidth: stroke.thin,
            borderColor: t.border,
            backgroundColor: t.surface0,
          }}
        >
          <SearchField
            theme={theme}
            value={ui.search}
            minTargetSize={compactTarget}
            onChangeText={(search) => setUi((prev) => ({ ...prev, search }))}
            placeholder="搜索任务、原因码"
          />
        </View>
      ) : null}

      {subBroken || (vm.datasetKind === "stale" && vm.error) ? (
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
        {showDockedSidebar ? (
          <View style={{ width: 208, flexShrink: 0 }}>
            <SourceListPane
              theme={theme}
              vm={vm}
              activeNavGroup={resolved.effectiveNavGroup}
              sourceMode={ui.sourceMode}
              hostLabel={host.label}
              compact={false}
              onSelectNav={(navGroup) =>
                setUi((prev) => ({ ...prev, navGroup, fromIncidentId: null }))
              }
              onChangeSourceMode={handleChangeSourceMode}
            />
          </View>
        ) : null}

        <View style={{ flex: 1, minWidth: 0 }}>
          {isIncidentView ? (
            <IncidentsCenter
              theme={theme}
              t={t}
              vm={vm}
              incScope={ui.incScope}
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
              selectedTaskId={resolved.selectedTask?.id ?? null}
              selectedSlotKey={resolved.selectedSlot?.slotKey ?? null}
              compact={isCompact}
              outExpanded={outExpanded}
              onToggleOutExpanded={() => setOutExpanded((prev) => !prev)}
              onSelectTask={handleSelectTask}
              onSelectSlot={handleSelectSlot}
            />
          ) : (
            <ScrollView style={{ flex: 1 }}>
              {resolved.visibleTasks.map((task) => (
                <TaskListRow
                  key={task.id}
                  t={t}
                  vm={vm}
                  task={task}
                  selected={resolved.selectedTask?.id === task.id}
                  selectedSlotKey={resolved.selectedSlot?.slotKey ?? null}
                  compact={isCompact}
                  onSelectRow={() => handleSelectTask(task)}
                  onSelectSlot={(slotKey) => handleSelectSlot(task.id, slotKey)}
                />
              ))}
            </ScrollView>
          )}

          <LegendBar
            t={t}
            summaryText={isIncidentView ? `${visibleCount} 条异常` : `${visibleCount} 项任务`}
            hostLabel={ui.sourceMode === "live" ? host.label : undefined}
            modeNote={
              ui.sourceMode === "demo"
                ? "演示视图"
                : "Paseo 只读观测 · 脚本定时可管理"
            }
          />
        </View>

        {showDockedInspector ? (
          <View style={{ width: 320, flexShrink: 0 }}>{inspectorNode}</View>
        ) : null}
      </View>

      <Modal
        open={isCompact && sidebarSheetOpen}
        title="定时任务视图与来源"
        onOpenChange={setSidebarSheetOpen}
      >
        <Modal.Content scrollable={false} style={{ minHeight: 360 }}>
          <SourceListPane
            theme={theme}
            vm={vm}
            activeNavGroup={resolved.effectiveNavGroup}
            sourceMode={ui.sourceMode}
            hostLabel={host.label}
            compact
            onSelectNav={(navGroup) => {
              setUi((prev) => ({ ...prev, navGroup, fromIncidentId: null }));
              setSidebarSheetOpen(false);
            }}
            onChangeSourceMode={(mode) => {
              handleChangeSourceMode(mode);
              setSidebarSheetOpen(false);
            }}
          />
        </Modal.Content>
      </Modal>

      <Modal
        open={!isWide && inspectorSheetOpen}
        title={isIncidentView ? "异常详情" : resolved.selectedTask?.raw.title ?? "任务检视器"}
        onOpenChange={setInspectorSheetOpen}
      >
        <Modal.Content scrollable={false} style={{ minHeight: 420 }}>
          {inspectorNode}
        </Modal.Content>
      </Modal>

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
