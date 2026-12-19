import { font } from "../ui/tokens";
import { type PluginSidebarItemProps, useSubscription } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Text, View } from "react-native";
import {
  LIVE_SPEED_SCREEN_ID,
  watchLiveSpeedSummary,
  type LiveSpeedSummary,
} from "../../shared/live-speed";
import { formatRate } from "./format";
import { createLiveSpeedPalette } from "./palette";

export function LiveSpeedSidebarItem({ theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  const [display, setDisplay] = useState<LiveSpeedSummary>({ liveRate: 0, runningCount: 0, waiting: false });
  const subInput = useMemo(() => ({}), []);
  const subState = useSubscription(watchLiveSpeedSummary, subInput, setDisplay);

  const palette = createLiveSpeedPalette(theme);
  const active = currentScreen?.screenId === LIVE_SPEED_SCREEN_ID;
  const { liveRate, runningCount, waiting } = display;
  const accent = palette.accent;
  const warn = palette.warning;
  let trailing = null;
  if (subState.status !== "error" && liveRate > 0) {
    trailing = (
      <View
        style={{
          paddingHorizontal: 6,
          height: 20,
          borderRadius: 999,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: palette.accentSoft,
        }}
      >
        <Text
          style={{
            color: accent,
            fontSize: font.small,
            fontWeight: "700",
            fontVariant: ["tabular-nums"],
          }}
        >
          {formatRate(liveRate)}/s
        </Text>
      </View>
    );
  } else if (subState.status !== "error" && runningCount > 0) {
    trailing = (
      <View
        style={{
          width: 8,
          height: 8,
          borderRadius: 4,
          backgroundColor: waiting ? warn : accent,
        }}
      />
    );
  }

  return (
    <SidebarRow
      icon="Gauge"
      label="Token 与速度"
      active={active}
      trailing={trailing}
      onPress={() => openScreen({ screenId: LIVE_SPEED_SCREEN_ID })}
    />
  );
}
