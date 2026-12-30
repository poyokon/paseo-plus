import type { PluginTheme } from "@getpaseo/plugin";
import { useSubscription, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Icon, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useRef, useState } from "react";
import { Text } from "react-native";
import {
  SCHEDULES_SCREEN_ID,
  watchSchedules,
  type ScheduleFeedPayload,
} from "../../shared/schedules";
import { createUiTokens, font, radius, space } from "../ui/tokens";
import {
  advanceFeedCursor,
  buildActiveScheduleViewModel,
  createFeedSeqCursor,
  shouldAcceptFeedPayload,
  type FeedSeqCursor,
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
    return buildActiveScheduleViewModel(feed, "live").counts.attention;
  }, [feed]);

  const broken =
    subscription.status === "error" ||
    subscription.status === "closed" ||
    feed?.datasetKind === "stale" ||
    Boolean(feed?.scriptError);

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
