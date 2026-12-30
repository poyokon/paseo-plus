import type { PluginTheme } from "@getpaseo/plugin";
import { FlatList, Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useState, type Dispatch, type SetStateAction } from "react";
import { Pressable, Text, View } from "react-native";
import { SCRIPT_SCHEDULE_SOURCE, type ScheduleFeedPayload } from "../../shared/schedules";
import {
  CODE_LABELS, ORIGIN_LABELS, SOURCE_LABELS, buildVerdictSentence, fmtDuration, fmtSGT,
  lookupLabel, type ScheduleSlotKind, type ScheduleTaskViewModel,
} from "../../shared/schedules-model";
import { Badge, Button, SearchField, row } from "../ui/primitives";
import { alphaHex, font, radius, readableTextColor, space, stroke } from "../ui/tokens";
import { boardPalette, boardSize as size } from "./board-tokens";
import {
  formatTaskNextLabel, resolveScriptRunMeta, runCategory, shortSlotKindLabel, visibleCards,
  type FeedRow, type RunFilter, type ScheduleBoard, type ScheduleSourceMode,
  type ScheduleUiState, type ScheduleUiTokens, type TaskGroup,
} from "./model";

type ChromeProps = {
  theme: PluginTheme;
  t: ScheduleUiTokens;
  board: ScheduleBoard;
  ui: ScheduleUiState;
  setUi: Dispatch<SetStateAction<ScheduleUiState>>;
  compact: boolean;
};

const filters: [RunFilter, string][] = [
  ["failed", "失败"], ["warning", "告警"], ["running", "执行中"], ["healthy", "正常"],
];

function groupLabel(group: TaskGroup) {
  if (group === "all") return "全部任务";
  if (group === "attention") return "需关注";
  if (group === "healthy") return "运行正常";
  return lookupLabel(SOURCE_LABELS, group.slice(7));
}

function selectGroup(ui: ScheduleUiState, group: TaskGroup): ScheduleUiState {
  return {
    ...ui, navGroup: ui.navGroup === "incidents" ? "incidents" : group, incidentGroup: group,
    focusedId: null, selection: null, selectedIncidentId: null, fromIncidentId: null, histPage: 0,
  };
}

export function Toolbar({ theme, t, board, ui, setUi, compact, sync, refreshing, hostLabel,
  onRefresh, onNew, onRules, onSource,
}: ChromeProps & {
  sync: string; refreshing: boolean; hostLabel: string;
  onRefresh(): void; onNew(): void; onRules(): void; onSource(mode: ScheduleSourceMode): void;
}) {
  const [searchOpen, setSearchOpen] = useState(false);
  const [menu, setMenu] = useState(false);
  const { focused, week, sources, taskGroup } = board;
  const completed = week.failed + week.succeeded;
  const rate = completed ? Math.round(100 * week.succeeded / completed) + "%" : "—";
  const summary = compact ? `近 7 天 · ${week.total} 次` : `近 7 天运行 ${week.total} 次`;
  const searching = searchOpen || !!ui.search;
  const target = compact ? size.compactTarget : undefined;
  const search = <SearchField theme={theme} value={ui.search} placeholder="搜索任务、原因码"
    accessibilityLabel="搜索定时任务" minTargetSize={target} autoFocus={compact}
    onChangeText={(search) => setUi((prev) => ({ ...prev, search, selection: null, histPage: 0 }))} />;
  const action = (label: string, selected: boolean, onPress: () => void, key = label) =>
    <Button key={key} theme={theme} label={label} size="sm" minTargetSize={target}
      selected={selected} variant="ghost" onPress={() => { setMenu(false); onPress(); }} />;
  const groups: TaskGroup[] = ["all", "attention", "healthy", ...Array.from(sources.keys(), (src) => `source:${src}` as const)];
  return <>
    <View style={{ flexDirection: "row", alignItems: "center", minHeight: 48, gap: compact ? 0 : space.sm,
      paddingHorizontal: compact ? space.sm : space.md, paddingVertical: space.sm,
      borderBottomWidth: stroke.thin, borderColor: t.border }}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text numberOfLines={1} style={{ fontSize: font.body, fontWeight: "600", color: t.foreground }}>
          {ui.sourceMode === "demo" && compact ? "演示 · " : ""}{focused?.raw.title ?? summary}
        </Text>
        <Text numberOfLines={1} style={{ fontSize: font.small, color: week.failed ? t.danger : t.muted }}>
          {focused && !compact ? summary + " · " : ""}{week.failed} 失败 · {compact ? "成功 " : "成功率 "}{rate}
        </Text>
      </View>
      {compact ? <Button theme={theme} label="" icon="Search" variant="ghost" size="sm" minTargetSize={target}
        accessibilityLabel="搜索" selected={searching} onPress={() => {
          if (searching) setUi((prev) => ({ ...prev, search: "" }));
          setSearchOpen(!searching);
        }} /> : <View style={{ width: size.search, flexShrink: 1 }}>{search}</View>}
      <Button theme={theme} label={compact ? "" : sync} icon="RefreshCw" variant="ghost" size="sm"
        minTargetSize={target} busy={refreshing} disabled={refreshing} showBusyIndicator
        accessibilityLabel="立即刷新本机定时任务" onPress={onRefresh} />
      <Button theme={theme} label={compact ? "" : "新建脚本"} icon="Plus" variant="primary"
        minTargetSize={target} size="sm" accessibilityLabel="新建脚本定时或规范草稿" onPress={onNew} />
      <Button theme={theme} label="" icon="HelpCircle" variant="ghost" size="sm"
        minTargetSize={target} accessibilityLabel="判定规则速查" onPress={onRules} />
      <Button theme={theme} label="" icon="Ellipsis" variant="ghost" size="sm"
        minTargetSize={target} accessibilityLabel="更多操作" expanded={menu} onPress={() => setMenu(true)} />
    </View>
    {compact && searching ? <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}>{search}</View> : null}
    <Modal open={menu} title="更多操作" onOpenChange={setMenu}>
      <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
        <Text style={{ color: t.muted, fontSize: font.small }}>数据源 · {hostLabel}</Text>
        <View style={row}>
          {action("实时", ui.sourceMode === "live", () => onSource("live"))}
          {action("演示场景 (8 任务)", ui.sourceMode === "demo", () => onSource("demo"))}
        </View>
        <Text style={{ color: t.muted, fontSize: font.small }}>运行视图</Text>
        <View style={row}>
          {(["list", "timeline"] as const).map((centerMode) => action(centerMode === "list" ? "列表" : "时刻",
            ui.navGroup !== "incidents" && ui.centerMode === centerMode,
            () => setUi((prev) => ({ ...prev, navGroup: taskGroup, centerMode, fromIncidentId: null }))))}
        </View>
        <Text style={{ color: t.muted, fontSize: font.small }}>任务与来源</Text>
        <View style={row}>{groups.map((group) => action(groupLabel(group), taskGroup === group,
          () => setUi((prev) => selectGroup(prev, group)), group))}</View>
      </Modal.Content>
    </Modal>
  </>;
}

export function ChipBar({ t, board, ui, setUi, compact }: ChromeProps) {
  const { focused, counts, pending, sources, taskGroup } = board;
  const colors = boardPalette(t);
  const incidents = ui.navGroup === "incidents";
  const chip = (label: string, color: string, active: boolean, onPress: () => void,
    count?: number, icon?: string, remove = false) => (
    <Pressable key={icon ?? label} accessibilityRole="button" accessibilityState={{ selected: active }}
      accessibilityLabel={remove ? "取消聚焦 " + label : count === undefined ? label : label + " " + count}
      onPress={onPress} style={({ pressed }) => ({
        flexDirection: "row", alignItems: "center", gap: space.xs + 1, maxWidth: size.card,
        minHeight: compact ? size.compactTarget : size.chip, paddingHorizontal: space.sm + 2,
        borderRadius: size.pill, borderWidth: stroke.thin, borderColor: active ? color : alphaHex(color, 0.4),
        backgroundColor: active ? t.tint(color) : pressed ? t.surface1 : t.surface0,
      })}>
      {icon ? <Icon name={icon} color={color} size={size.small} /> :
        <View style={{ width: 7, height: 7, borderRadius: radius.small, backgroundColor: color }} />}
      <Text numberOfLines={1} style={{ flexShrink: 1, color: remove ? color : t.foreground, fontSize: size.small }}>{label}</Text>
      {count !== undefined && <Text style={{ color: count ? color : t.muted, fontSize: font.small, fontWeight: "600" }}>{count}</Text>}
      {remove && <Icon name="X" color={color} size={font.small} />}
    </Pressable>
  );
  const source = sources.has(SCRIPT_SCHEDULE_SOURCE) ? SCRIPT_SCHEDULE_SOURCE : "paseo.heartbeat";
  return <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled"
    style={{ flexGrow: 0, flexShrink: 0 }} contentContainerStyle={{
      alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm,
    }}>
    {focused && chip(focused.raw.title, colors.violet, true,
      () => setUi((prev) => ({ ...prev, focusedId: null, fromIncidentId: null })), undefined, "CalendarClock", true)}
    {filters.map(([filter, label]) => chip(label, colors[filter], !incidents && ui.runFilter === filter,
      () => setUi((prev) => ({ ...prev, navGroup: taskGroup, fromIncidentId: null, selection: null,
        histPage: 0, runFilter: prev.runFilter === filter ? null : filter })), counts[filter]))}
    {chip("异常事件", colors.failed, incidents, () => setUi((prev) => ({ ...prev,
      navGroup: incidents ? taskGroup : "incidents", incidentGroup: taskGroup, runFilter: null, fromIncidentId: null,
    })), pending, "AlertTriangle")}
    {taskGroup !== "all" ? chip(groupLabel(taskGroup), colors.violet, true,
      () => setUi((prev) => selectGroup(prev, "all")), undefined, "ListFilter")
      : sources.has(source) && chip(lookupLabel(SOURCE_LABELS, source), colors.heartbeat, false,
        () => setUi((prev) => selectGroup(prev, `source:${source}`)), sources.get(source),
        source === SCRIPT_SCHEDULE_SOURCE ? "Terminal" : "HeartPulse")}
  </ScrollView>;
}

function statusColor(t: ScheduleUiTokens, kind: ScheduleSlotKind) {
  if (kind === "miss") return boardPalette(t).failed;
  if (kind === "lost") return t.muted;
  const category = runCategory(kind);
  return category ? boardPalette(t)[category] : t.muted;
}

function HealthStrip({ t, task }: { t: ScheduleUiTokens; task: ScheduleTaskViewModel }) {
  const slots = task.recentStrip;
  return <View accessibilityLabel={`最近 ${slots.length} 轮 ${slots.map((s) => shortSlotKindLabel(s.kind)).join("、")}`}
    style={{ flexDirection: "row", gap: size.slotGap }}>
    {Array.from({ length: 10 }, (_, index) => {
      const slot = slots[index + slots.length - 10];
      return <View key={index} style={{
        width: size.slotWidth, height: size.slotHeight, borderRadius: size.slotRadius,
        backgroundColor: slot ? statusColor(t, slot.kind) : t.surface2,
        opacity: slot && !runCategory(slot.kind) ? 0.45 : 1,
      }} />;
    })}
  </View>;
}

function ScheduleCard({ t, task, selected, asOf, onPress }: {
  t: ScheduleUiTokens; task: ScheduleTaskViewModel; selected: boolean; asOf: string; onPress(): void;
}) {
  const { raw, latestSlot, meaningfulSlots } = task;
  const colors = boardPalette(t);
  const inactive = raw.plan !== "active";
  const heartbeat = raw.source === "paseo.heartbeat";
  const icon = inactive ? "CalendarX2" : heartbeat ? "HeartPulse" : raw.source === SCRIPT_SCHEDULE_SOURCE ? "Terminal" : "CalendarClock";
  const latest = latestSlot && runCategory(latestSlot.kind);
  const alert = latest === "failed" || latest === "warning";
  const failed = meaningfulSlots.filter((s) => runCategory(s.kind) === "failed").length;
  const total = meaningfulSlots.filter((s) => s.run).length;
  const next = formatTaskNextLabel(task, asOf);
  const state = !inactive && raw.next_at && !next.isWarn ? "下次 " + next.label : next.label;
  return <Pressable accessibilityRole="button" accessibilityState={{ selected }}
    accessibilityLabel={`聚焦 ${raw.title} · ${total} 次运行 · ${failed} 失败 · ${state}`}
    onPress={onPress} style={({ pressed }) => ({
      width: size.card, minHeight: 96, gap: radius.small, paddingVertical: space.sm + 1,
      paddingHorizontal: space.md - 1, borderRadius: radius.large,
      borderWidth: selected ? size.selectedBorder : stroke.thin,
      borderColor: selected ? t.accent : alert ? alphaHex(colors[latest], 0.55) : t.border,
      backgroundColor: selected ? t.accentSoft : pressed ? t.surface1 : t.surface0,
      opacity: inactive && !selected ? 0.75 : 1,
    })}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: radius.small }}>
      <Icon name={icon} size={size.small} color={inactive ? t.muted : heartbeat ? colors.heartbeat : colors.violet} />
      <Text numberOfLines={1} style={{ flex: 1, fontSize: size.small, fontWeight: "600", color: t.foreground }}>{raw.title}</Text>
      {latest === "running" ? <View accessibilityLabel="执行中" style={{
        width: space.sm, height: space.sm, borderRadius: radius.small, backgroundColor: colors.healthy,
      }} /> : failed > 0 ? <Text style={{ color: colors.failed, fontWeight: "800", fontSize: font.small }}>✕{failed}</Text> : null}
    </View>
    <HealthStrip t={t} task={task} />
    <View>
      <Text numberOfLines={1} style={{ fontSize: font.small, lineHeight: 17, color: t.muted }}>{task.cadenceLabel} · {task.sourceLabel}</Text>
      <Text numberOfLines={1} style={{ fontSize: font.small, lineHeight: 17, color: next.isWarn ? colors.warning : t.foreground }}>
        {state} · {total} 次运行
      </Text>
    </View>
  </Pressable>;
}

export function ScheduleStrip({ t, board, compact, width, asOf, onFocus }: {
  t: ScheduleUiTokens; board: ScheduleBoard; compact: boolean; width: number; asOf: string;
  onFocus(id: string | null): void;
}) {
  const [expanded, setExpanded] = useState(false);
  const { cards, focused } = board;
  if (!cards.length) return null;
  const capacity = Math.floor((width - 2 * space.md + space.sm) / (size.card + space.sm));
  const shown = visibleCards(cards, focused?.id ?? null, capacity, compact || expanded);
  const spacing = { gap: space.sm, paddingHorizontal: space.md, paddingTop: space.xs, paddingBottom: space.sm };
  const items = shown.map((task) => <ScheduleCard key={task.id} task={task} t={t} asOf={asOf}
    selected={focused === task} onPress={() => onFocus(focused === task ? null : task.id)} />);
  if (compact) return <ScrollView horizontal showsHorizontalScrollIndicator={false}
    style={{ flexGrow: 0, flexShrink: 0 }} contentContainerStyle={spacing}>{items}</ScrollView>;
  const label = expanded ? "收起" : `另外 ${cards.length - shown.length} 个任务`;
  const color = boardPalette(t).violet;
  return <ScrollView style={{ flexGrow: 0, maxHeight: "38%" }}
    contentContainerStyle={{ ...spacing, flexDirection: "row", flexWrap: "wrap" }}>
    {items}
    {cards.length > capacity && <Pressable accessibilityRole="button" accessibilityLabel={label}
      accessibilityState={{ expanded }} onPress={() => setExpanded(!expanded)} style={({ pressed }) => ({
        width: size.card, minHeight: 84, justifyContent: "center", alignItems: "center", gap: space.xs,
        borderRadius: radius.large, borderWidth: stroke.thin, borderStyle: "dashed",
        borderColor: t.border, backgroundColor: pressed ? t.surface1 : t.surface0,
      })}>
      <Icon name={expanded ? "ChevronUp" : "ChevronDown"} size={font.title} color={color} />
      <Text style={{ fontSize: size.small, fontWeight: "600", color }}>{label}</Text>
    </Pressable>}
  </ScrollView>;
}

function RunRow({ theme, t, item, selected, scripts, onSelect }: {
  theme: PluginTheme; t: ScheduleUiTokens; item: Extract<FeedRow, { type: "round" }>;
  selected: boolean; scripts?: ScheduleFeedPayload["scriptTasks"]; onSelect(id: string, key: string): void;
}) {
  const { task, slot } = item;
  const { run, kind } = slot;
  const category = runCategory(kind);
  const failed = category === "failed";
  const color = statusColor(t, kind);
  const icon = failed ? "CircleX" : category === "healthy" ? "CircleCheck" : category === "running" ? "Loader"
    : category === "warning" ? "TriangleAlert" : "CircleHelp";
  const label = shortSlotKindLabel(kind);
  const time = fmtSGT(slot.at, "hms");
  const summary = resolveScriptRunMeta(task.raw.source === SCRIPT_SCHEDULE_SOURCE ? scripts?.[task.id] : undefined, run)?.summary ??
    (slot.code ? lookupLabel(CODE_LABELS, slot.code) : run ? buildVerdictSentence(task.raw, run) : slot.meta?.coverageNote);
  const duration = run?.started_at && run.ended_at ? fmtDuration(run.started_at, run.ended_at) : null;
  const meta = [failed ? time : null, duration, run && lookupLabel(ORIGIN_LABELS, run.origin),
    slot.attempts.length > 1 && `${slot.attempts.length} 次尝试`, task.raw.owner].filter(Boolean).join(" · ");
  return <Pressable accessibilityRole="button" accessibilityState={{ selected }}
    accessibilityLabel={`查看运行 ${task.raw.title} ${label} ${time}`}
    onPress={() => onSelect(task.id, slot.slotKey)} style={({ pressed }) => ({
      flexDirection: "row", alignItems: "flex-start", minHeight: size.compactTarget, gap: space.sm + 2,
      paddingVertical: space.sm + 2, paddingHorizontal: space.md, borderRadius: radius.medium,
      backgroundColor: selected ? t.surface2 : pressed ? t.surface1 :
        failed || category === "warning" ? alphaHex(color, t.dark ? 0.1 : 0.05) : t.surface0,
    })}>
    <View style={{ position: "absolute", left: 0, top: space.md - 1, bottom: space.md - 1,
      width: size.rail, borderRadius: size.slotRadius, backgroundColor: color, opacity: category === "healthy" ? 0.6 : 1 }} />
    <Icon name={icon} size={font.title} color={color} />
    <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Text numberOfLines={1} style={{ flex: 1, color: t.foreground, fontSize: font.body,
          fontWeight: category === "healthy" ? "500" : "700" }}>{task.raw.title}</Text>
        {failed ? <Text style={{ backgroundColor: color, borderRadius: radius.small, paddingHorizontal: space.sm,
          lineHeight: 20, fontWeight: "600", fontSize: font.small, color: readableTextColor(t.surface0, color) }}>{label}</Text>
          : <Text style={{ fontSize: font.small, color: t.muted }}>{fmtSGT(slot.at, "hm")}</Text>}
      </View>
      <Text numberOfLines={1} style={{ color: t.muted, fontSize: font.small }}>{meta}</Text>
      <View style={{ ...row, gap: space.xs }}>
        {!failed && <Badge theme={theme} color={color} label={label} />}
        <Badge theme={theme} label={task.sourceLabel} />
      </View>
      {!!summary && <Text numberOfLines={2} style={{ color: failed ? color : t.muted, fontSize: size.small, lineHeight: 19 }}>{summary}</Text>}
    </View>
  </Pressable>;
}

export function RunFeed({ theme, t, rows, asOf, taskId, slotKey, scripts, onSelect }: {
  theme: PluginTheme; t: ScheduleUiTokens; rows: FeedRow[]; asOf: string;
  taskId?: string; slotKey?: string; scripts?: ScheduleFeedPayload["scriptTasks"];
  onSelect(id: string, key: string): void;
}) {
  const today = fmtSGT(asOf, "date");
  return <FlatList data={rows} keyExtractor={(item) => item.key} style={{ flex: 1, minHeight: 0 }}
    contentContainerStyle={{ paddingHorizontal: space.xs, paddingBottom: space.xl }}
    initialNumToRender={16} windowSize={7} renderItem={({ item }) => {
      if (item.type === "round") return <RunRow theme={theme} t={t} item={item} scripts={scripts}
        selected={item.task.id === taskId && item.slot.slotKey === slotKey} onSelect={onSelect} />;
      const current = item.date === today;
      const color = current ? boardPalette(t).violet : t.muted;
      return <View accessibilityRole="header" style={{ ...row, gap: radius.small, minHeight: space.xxl,
        paddingHorizontal: space.md, paddingTop: space.sm }}>
        <Icon name={current ? "CalendarCheck" : "CalendarDays"} size={font.small} color={color} />
        <Text style={{ color, fontSize: font.small, fontWeight: "600" }}>{current ? "今天 · " : ""}{item.date}</Text>
        <Text style={{ fontSize: font.small, color: t.muted }}>{item.count} 条</Text>
        {item.failed > 0 && <Text style={{ fontSize: font.small, color: t.danger }}>{item.failed} 失败</Text>}
      </View>;
    }} />;
}
