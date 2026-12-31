import { font } from "../ui/tokens";
import {
  type PluginHostSummary,
  type PluginSidebarItemProps,
  useHosts,
  useSubscription,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import {
  LIVE_SPEED_SCREEN_ID,
  watchLiveSpeedSummary,
  type LiveSpeedSummary,
  type SidebarRateMode,
} from "../../shared/live-speed";
import { formatRate } from "./format";
import {
  type LiveSpeedHostEntry,
  useLiveSpeedHosts,
  useLiveClock,
} from "./host-registry";
import {
  aggregateSidebarSummary,
  type AggregatedSidebarSummary,
} from "./multi-host";
import { createLiveSpeedPalette, hueColor, type HueName } from "./palette";
import { useSidebarRateMode } from "./sidebar-mode";

const SPLIT_HOST_HUES: readonly HueName[] = ["green", "sky", "violet", "amber", "teal"];
const MAX_SPLIT_PILLS = 2;

function LiveSpeedSidebarRow({
  theme,
  currentScreen,
  openScreen,
  summary,
  rateMode,
  isMultiHost,
}: Pick<PluginSidebarItemProps, "theme" | "currentScreen" | "openScreen"> & {
  summary: AggregatedSidebarSummary;
  rateMode: SidebarRateMode;
  isMultiHost: boolean;
}) {
  const palette = createLiveSpeedPalette(theme);
  const active = currentScreen?.screenId === LIVE_SPEED_SCREEN_ID;
  const { liveRate, runningCount, waiting, allErrored, hostItems } = summary;
  const accent = palette.accent;
  const warn = palette.warning;
  let trailing = null;

  if (!allErrored && rateMode === "split" && isMultiHost && hostItems.length > 0) {
    const activeHosts = hostItems
      .map((item, hostIndex) => ({ item, hostIndex }))
      .filter(({ item }) => item.liveRate > 0 || item.runningCount > 0);
    if (activeHosts.length > 0) {
      const visibleHosts = activeHosts.length > MAX_SPLIT_PILLS
        ? activeHosts.slice(0, MAX_SPLIT_PILLS)
        : activeHosts;
      const overflowCount = activeHosts.length - visibleHosts.length;
      const accessibleText = activeHosts
        .map(({ item }) => (item.liveRate > 0 ? `${item.label} ${formatRate(item.liveRate)}/s` : `${item.label} 运行中`))
        .join("，");
      trailing = (
        <View
          accessibilityLabel={accessibleText}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            flexShrink: 0,
          }}
        >
          {visibleHosts.map(({ item, hostIndex }) => {
            const hueName = SPLIT_HOST_HUES[hostIndex % SPLIT_HOST_HUES.length]!;
            const pillTextColor = hueColor(theme, hueName, "text");
            const pillBgColor = hueColor(theme, hueName, "soft");
            return (
              <View
                key={item.hostId}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 3,
                  paddingHorizontal: 5,
                  height: 20,
                  borderRadius: 999,
                  backgroundColor: pillBgColor,
                }}
              >
                {item.liveRate > 0 ? (
                  <Text
                    numberOfLines={1}
                    style={{
                      color: pillTextColor,
                      fontSize: font.small,
                      fontWeight: "700",
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {`${item.shortTag} ${formatRate(item.liveRate)}/s`}
                  </Text>
                ) : (
                  <>
                    <Text
                      numberOfLines={1}
                      style={{
                        color: pillTextColor,
                        fontSize: font.small,
                        fontWeight: "700",
                      }}
                    >
                      {item.shortTag}
                    </Text>
                    <View
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 3,
                        backgroundColor: item.waiting ? warn : pillTextColor,
                      }}
                    />
                  </>
                )}
              </View>
            );
          })}
          {overflowCount > 0 && (
            <View
              style={{
                paddingHorizontal: 5,
                height: 20,
                borderRadius: 999,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: theme.colors.surface2,
              }}
            >
              <Text
                numberOfLines={1}
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: font.small,
                  fontWeight: "600",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {`+${overflowCount}`}
              </Text>
            </View>
          )}
        </View>
      );
    }
  } else if (!allErrored && liveRate > 0) {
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
  rateMode,
  isMultiHost,
}: PluginSidebarItemProps & {
  hosts: readonly PluginHostSummary[];
  registry: ReadonlyMap<string, LiveSpeedHostEntry>;
  rateMode: SidebarRateMode;
  isMultiHost: boolean;
}) {
  const [fallbackSummary, setFallbackSummary] = useState<LiveSpeedSummary & { receivedAt?: number }>({
    liveRate: 0,
    runningCount: 0,
    waiting: false,
  });
  const subInput = useMemo(() => ({}), []);
  const receive = useCallback((event: LiveSpeedSummary) => setFallbackSummary({ ...event, receivedAt: Date.now() }), []);
  const subState = useSubscription(watchLiveSpeedSummary, subInput, receive);
  const now = useLiveClock([fallbackSummary.receivedAt]);
  const summary = useMemo(
    () =>
      aggregateSidebarSummary({
        hosts,
        registry,
        currentHostId: host.id,
        fallbackSummary,
        fallbackReceivedAt: fallbackSummary.receivedAt,
        now,
        fallbackStatus: subState.status,
      }),
    [hosts, registry, host.id, fallbackSummary, subState.status, now],
  );
  return (
    <LiveSpeedSidebarRow
      theme={theme}
      currentScreen={currentScreen}
      openScreen={openScreen}
      summary={summary}
      rateMode={rateMode}
      isMultiHost={isMultiHost}
    />
  );
}

export function LiveSpeedSidebarItem(props: PluginSidebarItemProps) {
  const hosts = useHosts();
  const registry = useLiveSpeedHosts();
  const now = useLiveClock(Array.from(registry.values(), entry => entry.summaryReceivedAt));
  const { mode: rateMode } = useSidebarRateMode();
  const isMultiHost = hosts.length > 1;
  if (!registry.has(props.host.id)) {
    return (
      <LiveSpeedSidebarFallback
        {...props}
        hosts={hosts}
        registry={registry}
        rateMode={rateMode}
        isMultiHost={isMultiHost}
      />
    );
  }
  const summary = aggregateSidebarSummary({
    hosts,
    registry,
    currentHostId: props.host.id,
    now,
  });
  return (
    <LiveSpeedSidebarRow
      theme={props.theme}
      currentScreen={props.currentScreen}
      openScreen={props.openScreen}
      summary={summary}
      rateMode={rateMode}
      isMultiHost={isMultiHost}
    />
  );
}
