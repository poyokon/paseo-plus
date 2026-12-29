import { font } from "../ui/tokens";
import {
  type PluginHostSummary,
  type PluginSidebarItemProps,
  useHosts,
  useSubscription,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Text, View } from "react-native";
import {
  LIVE_SPEED_SCREEN_ID,
  watchLiveSpeedSummary,
  type LiveSpeedSummary,
} from "../../shared/live-speed";
import { formatRate } from "./format";
import {
  type LiveSpeedHostEntry,
  useLiveSpeedHosts,
} from "./host-registry";
import {
  aggregateSidebarSummary,
  type AggregatedSidebarSummary,
} from "./multi-host";
import { createLiveSpeedPalette } from "./palette";

function LiveSpeedSidebarRow({
  theme,
  currentScreen,
  openScreen,
  summary,
}: Pick<PluginSidebarItemProps, "theme" | "currentScreen" | "openScreen"> & {
  summary: AggregatedSidebarSummary;
}) {
  const palette = createLiveSpeedPalette(theme);
  const active = currentScreen?.screenId === LIVE_SPEED_SCREEN_ID;
  const { liveRate, runningCount, waiting, allErrored } = summary;
  const accent = palette.accent;
  const warn = palette.warning;
  let trailing = null;
  if (!allErrored && liveRate > 0) {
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
  } else if (!allErrored && runningCount > 0) {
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

function LiveSpeedSidebarFallback({
  theme,
  host,
  currentScreen,
  openScreen,
  hosts,
  registry,
}: PluginSidebarItemProps & {
  hosts: readonly PluginHostSummary[];
  registry: ReadonlyMap<string, LiveSpeedHostEntry>;
}) {
  const [fallbackSummary, setFallbackSummary] = useState<LiveSpeedSummary>({
    liveRate: 0,
    runningCount: 0,
    waiting: false,
  });
  const subInput = useMemo(() => ({}), []);
  const subState = useSubscription(watchLiveSpeedSummary, subInput, setFallbackSummary);
  const summary = useMemo(
    () =>
      aggregateSidebarSummary({
        hosts,
        registry,
        currentHostId: host.id,
        fallbackSummary,
        fallbackStatus: subState.status,
      }),
    [hosts, registry, host.id, fallbackSummary, subState.status],
  );
  return (
    <LiveSpeedSidebarRow
      theme={theme}
      currentScreen={currentScreen}
      openScreen={openScreen}
      summary={summary}
    />
  );
}

export function LiveSpeedSidebarItem(props: PluginSidebarItemProps) {
  const hosts = useHosts();
  const registry = useLiveSpeedHosts();
  if (!registry.has(props.host.id)) {
    return <LiveSpeedSidebarFallback {...props} hosts={hosts} registry={registry} />;
  }
  const summary = aggregateSidebarSummary({
    hosts,
    registry,
    currentHostId: props.host.id,
  });
  return (
    <LiveSpeedSidebarRow
      theme={props.theme}
      currentScreen={props.currentScreen}
      openScreen={props.openScreen}
      summary={summary}
    />
  );
}
