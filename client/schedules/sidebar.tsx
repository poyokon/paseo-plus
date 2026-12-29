import type { PluginTheme } from "@getpaseo/plugin";
import { useSubscription, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  SCHEDULES_SCREEN_ID,
  watchSchedules,
  type ScheduleFeedPayload,
} from "../../shared/schedules";
import {
  SOURCE_LABELS,
  buildScheduleViewModel,
  fmtSGT,
  lookupLabel,
  type ScheduleViewModel,
} from "../../shared/schedules-model";
import { createUiTokens, font, radius, space, stroke } from "../ui/tokens";
import {
  advanceFeedCursor,
  createFeedSeqCursor,
  shouldAcceptFeedPayload,
  type FeedSeqCursor,
  type ScheduleNavGroup,
  type ScheduleSourceMode,
} from "./model";

function SchedulesSidebarItemInner({
  theme,
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  const [feed, setFeed] = useState<ScheduleFeedPayload>();
  const seqCursorRef = useRef<FeedSeqCursor>(createFeedSeqCursor());
  const acceptFeed = useCallback((next: ScheduleFeedPayload) => {
    if (!shouldAcceptFeedPayload(seqCursorRef.current, next)) return;
    seqCursorRef.current = advanceFeedCursor(seqCursorRef.current, next);
    setFeed(next);
  }, []);
  const subscription = useSubscription(watchSchedules, {}, acceptFeed);
  const t = createUiTokens(theme);

  const attentionCount = useMemo(() => {
    if (!feed || feed.tasks.length === 0) return 0;
    const vm = buildScheduleViewModel(
      { as_of: feed.asOf, tasks: feed.tasks },
      {
        datasetKind: feed.datasetKind,
        lastTrustedAsOf: feed.lastTrustedAsOf,
        sourceDirLabel: feed.sourceDirLabel,
        planFirstObserved: feed.planFirstObserved ?? null,
        manualAnnotationKeys: feed.manualAnnotationKeys ?? null,
        skippedFiles: feed.skippedFiles,
      },
    );
    return vm.counts.attention;
  }, [feed]);

  const broken =
    subscription.status === "error" ||
    subscription.status === "closed" ||
    feed?.datasetKind === "stale";

  return (
    <SidebarRow
      label="定时任务"
      icon="CalendarClock"
      active={currentScreen?.screenId === SCHEDULES_SCREEN_ID}
      onPress={() => openScreen({ screenId: SCHEDULES_SCREEN_ID })}
      trailing={
        broken ? (
          <Icon name="AlertCircle" color={t.danger} size={16} />
        ) : attentionCount > 0 ? (
          <Text
            accessibilityLabel={`${attentionCount} 项需关注`}
            style={{
              color: t.foreground,
              fontWeight: "700",
              fontSize: font.small,
              paddingHorizontal: space.sm,
              lineHeight: 20,
              borderRadius: radius.large,
              backgroundColor: t.accentSoft,
              fontVariant: ["tabular-nums"],
            }}
          >
            {attentionCount}
          </Text>
        ) : null
      }
    />
  );
}

export function SchedulesSidebarItem(props: PluginSidebarItemProps) {
  return <SchedulesSidebarItemInner key={props.host.id} {...props} />;
}

interface SourceListItem {
  key: ScheduleNavGroup;
  name: string;
  icon: string;
  count: number;
  tone: "muted" | "warning" | "danger";
}

export function SourceListPane({
  theme,
  vm,
  activeNavGroup,
  sourceMode,
  hostLabel,
  compact,
  onSelectNav,
  onChangeSourceMode,
}: {
  theme: PluginTheme;
  vm: ScheduleViewModel;
  activeNavGroup: ScheduleNavGroup;
  sourceMode: ScheduleSourceMode;
  hostLabel?: string;
  compact: boolean;
  onSelectNav(group: ScheduleNavGroup): void;
  onChangeSourceMode(mode: ScheduleSourceMode): void;
}) {
  const t = createUiTokens(theme);

  const viewItems: SourceListItem[] = [
    { key: "all", name: "全部任务", icon: "Layers", count: vm.counts.all, tone: "muted" },
    {
      key: "attention",
      name: "需关注",
      icon: "AlertCircle",
      count: vm.counts.attention,
      tone: vm.counts.attention > 0 ? "warning" : "muted",
    },
    {
      key: "incidents",
      name: "异常事件",
      icon: "AlertTriangle",
      count: vm.counts.unverifiedInc,
      tone: vm.counts.unverifiedInc > 0 ? "danger" : "muted",
    },
    {
      key: "healthy",
      name: "运行正常",
      icon: "CheckCircle2",
      count: vm.counts.healthy,
      tone: "muted",
    },
  ];

  const sourceKeys = [...new Set(vm.tasks.map((task) => task.raw.source))];
  const sourceItems: SourceListItem[] = sourceKeys.map((src) => ({
    key: `source:${src}`,
    name: lookupLabel(SOURCE_LABELS, src),
    icon: "Server",
    count: vm.tasks.filter((task) => task.raw.source === src).length,
    tone: "muted",
  }));

  const rowHeight = compact ? 44 : 32;

  const renderItem = (item: SourceListItem) => {
    const active = activeNavGroup === item.key;
    const countColor = active
      ? t.accent
      : item.tone === "danger"
        ? t.danger
        : item.tone === "warning"
          ? t.warning
          : t.muted;

    return (
      <Pressable
        key={item.key}
        accessibilityRole="button"
        accessibilityLabel={`${item.name} ${item.count}`}
        accessibilityState={{ selected: active }}
        onPress={() => onSelectNav(item.key)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          minHeight: rowHeight,
          paddingHorizontal: space.sm,
          borderRadius: radius.small,
          backgroundColor: active ? t.accentSoft : pressed ? t.surface2 : "transparent",
        })}
      >
        <Icon name={item.icon} size={15} color={active ? t.accent : t.muted} />
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            fontSize: font.small + 1,
            fontWeight: active ? "600" : "400",
            color: active ? t.accent : t.foreground,
          }}
        >
          {item.name}
        </Text>
        <Text
          style={{
            fontSize: font.small,
            fontWeight: item.tone !== "muted" || active ? "600" : "400",
            color: countColor,
            fontVariant: ["tabular-nums"],
          }}
        >
          {item.count}
        </Text>
      </Pressable>
    );
  };

  let freshnessLine = "";
  if (vm.datasetKind === "demo") {
    freshnessLine = `演示 · ${fmtSGT(vm.asOf, "mdhm")}`;
  } else if (vm.datasetKind === "stale") {
    freshnessLine = vm.lastTrustedAsOf
      ? `刷新中断 · 最后可信 ${fmtSGT(vm.lastTrustedAsOf, "mdhm")}`
      : "刷新中断 · 尚无历史可信快照";
  } else {
    freshnessLine = vm.lastTrustedAsOf
      ? `本机实时 · ${fmtSGT(vm.lastTrustedAsOf, "mdhm")}`
      : "本机实时 · 等待采集";
  }

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: compact ? t.surface0 : t.surface1,
        borderRightWidth: compact ? stroke.none : stroke.thin,
        borderColor: t.border,
      }}
    >
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ padding: space.sm, gap: space.md }}
      >
        <View style={{ gap: 2 }}>
          <Text
            style={{
              fontSize: 11,
              fontWeight: "600",
              color: t.muted,
              paddingHorizontal: space.sm,
              paddingBottom: space.xs,
            }}
          >
            视图
          </Text>
          {viewItems.map(renderItem)}
        </View>

        {sourceItems.length > 0 ? (
          <View style={{ gap: 2 }}>
            <Text
              style={{
                fontSize: 11,
                fontWeight: "600",
                color: t.muted,
                paddingHorizontal: space.sm,
                paddingBottom: space.xs,
              }}
            >
              来源
            </Text>
            {sourceItems.map(renderItem)}
          </View>
        ) : null}
      </ScrollView>

      <View
        style={{
          padding: space.sm,
          borderTopWidth: stroke.thin,
          borderColor: t.border,
          gap: space.xs,
        }}
      >
        <View
          accessibilityRole="tablist"
          accessibilityLabel="数据源切换"
          style={{
            flexDirection: "row",
            backgroundColor: t.surface2,
            borderRadius: radius.medium,
            padding: 2,
            gap: 2,
          }}
        >
          {(
            [
              ["live", "本机实时"],
              ["demo", "演示 (8)"],
            ] as const
          ).map(([mode, label]) => {
            const selected = sourceMode === mode;
            return (
              <Pressable
                key={mode}
                accessibilityRole="tab"
                accessibilityLabel={label}
                accessibilityState={{ selected }}
                onPress={() => onChangeSourceMode(mode)}
                style={({ pressed }) => ({
                  flex: 1,
                  minHeight: compact ? 44 : 28,
                  alignItems: "center",
                  justifyContent: "center",
                  borderRadius: radius.small,
                  backgroundColor: selected ? t.surface0 : pressed ? t.surface1 : "transparent",
                })}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: font.small,
                    fontWeight: selected ? "600" : "400",
                    color: selected ? t.foreground : t.muted,
                  }}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <Text
          numberOfLines={1}
          style={{
            fontSize: 11,
            color: vm.datasetKind === "stale" ? t.danger : t.muted,
            paddingHorizontal: space.xs,
            fontVariant: ["tabular-nums"],
          }}
        >
          {freshnessLine}
        </Text>

        {sourceMode === "live" && hostLabel ? (
          <Text
            numberOfLines={1}
            style={{ fontSize: 11, color: t.muted, paddingHorizontal: space.xs }}
          >
            主机：{hostLabel}
          </Text>
        ) : null}

        {vm.skippedFiles && vm.skippedFiles > 0 ? (
          <Text
            numberOfLines={2}
            style={{ fontSize: 11, color: t.warning, paddingHorizontal: space.xs }}
          >
            已跳过 {vm.skippedFiles} 份损坏或超限文件
          </Text>
        ) : null}
      </View>
    </View>
  );
}
