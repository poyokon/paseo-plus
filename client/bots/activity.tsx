import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { View } from "react-native";
import { StatusDot } from "../ui/primitives";
import { createUiTokens } from "../ui/tokens";
import type { BotIndicatorTone } from "./model";

export function BotActivity({ theme, tone, unread = 0 }: {
  theme: PluginTheme; tone: BotIndicatorTone; unread?: number;
}) {
  const t = createUiTokens(theme);
  if (tone === "warning") return <Icon name="CircleHelp" size={15} color={t.warning} />;
  if (tone === "danger") return <StatusDot theme={theme} tone="danger" />;
  if (tone === "info") return <View accessibilityLabel="运行中" style={{
    width: 12, height: 12, borderRadius: 6, borderWidth: 2, borderColor: t.statusInfo,
  }} />;
  return unread ? <StatusDot theme={theme} tone="success" /> : null;
}
