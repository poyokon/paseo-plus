import { GeneratedAvatar } from "./generated-avatar";
import type { PluginTheme } from "@getpaseo/plugin";
import { useAgent } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import type { BotRecord } from "../../shared/bots";
import type { FactoryRun } from "../../shared/factory";
import { row } from "../ui/primitives";
import { alphaHex, font } from "../ui/tokens";

function rgb(color: string) {
  const hex = alphaHex(color, 1);
  if (!/^#[0-9a-f]{8}$/i.test(hex)) return null;
  return [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16));
}

function luminance(color: number[]) {
  const linear = color.map((channel) => {
    const v = channel / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

function avatarForeground(accent: string, surface: string | undefined, minimum: number) {
  const foreground = rgb(accent);
  const base = surface && rgb(surface);
  if (!foreground || !base) return accent;
  const background = luminance(base.map((channel, index) => (channel * 219 + foreground[index]! * 36) / 255));
  const toward = (background + 0.05) / 0.05 >= 1.05 / (background + 0.05) ? 0 : 255;
  for (let step = 0; step <= 100; step++) {
    const candidate = foreground.map((channel) => Math.round(channel + (toward - channel) * step / 100));
    const light = luminance(candidate);
    if ((Math.max(light, background) + 0.05) / (Math.min(light, background) + 0.05) >= minimum) {
      return `#${candidate.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
    }
  }
  return toward === 0 ? "#000000" : "#ffffff";
}

export function BotAvatar({ bot, size = 40, surface }: { bot: Pick<BotRecord, "avatar">; size?: number; surface?: string }) {
  const { accent, kind, value } = bot.avatar;
  if (kind === "generated") return <View style={{ width: size, height: size, overflow: "hidden",
    borderRadius: size * 0.32, alignItems: "center", justifyContent: "center", backgroundColor: "#fff" }}>
    <GeneratedAvatar id={value} size={size} accent={accent} />
  </View>;
  const ink = avatarForeground(accent, surface, kind === "icon" ? 3 : 4.5);
  return <View style={{ width: size, height: size, borderRadius: size * 0.32, borderWidth: 1,
    borderColor: alphaHex(accent, 0.55), backgroundColor: alphaHex(accent, 0.14),
    justifyContent: "center", alignItems: "center", flexShrink: 0 }}>
    {kind === "icon" ? <Icon name={value} size={size * 0.52} color={ink} />
      : <Text numberOfLines={1} style={{ color: ink, fontSize: size * 0.46, fontWeight: "700" }}>{value}</Text>}
  </View>;
}

export function BotIdentity({ bot, theme, roleLines = 2 }: { bot: BotRecord; theme: PluginTheme; roleLines?: number }) {
  return <View style={{ ...row, flexGrow: 1, flexShrink: 1, minWidth: 0, flexWrap: "nowrap" }}>
    <BotAvatar bot={bot} surface={theme.colors.surface1} />
    <View style={{ flex: 1, minWidth: 0 }}>
      <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: font.title, fontWeight: "700" }}>{bot.name}</Text>
      {!!bot.roleTitle && <Text numberOfLines={roleLines} style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>{bot.roleTitle}</Text>}
    </View>
  </View>;
}

export function botRuns(bot: BotRecord, runs: readonly FactoryRun[]) {
  const threads = new Set([bot.activeAgentId, ...bot.threads.map(({ agentId }) => agentId)]);
  return runs.filter((run) => !run.archivedAt && (run.originBotId ? run.originBotId === bot.id : run.originAgentId && threads.has(run.originAgentId)));
}

export function useBotAgent(agentId: string | null, hostId: string) {
  return useAgent(agentId ? { kind: "agent", id: agentId, hostId, key: JSON.stringify([hostId, agentId]) } : "");
}
