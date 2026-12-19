import type { PluginTheme } from "@getpaseo/plugin";
import { useAgent } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import type { BotRecord } from "../../shared/bots";
import type { FactoryRun } from "../../shared/factory";
import { row } from "../ui/primitives";
import { alphaHex, font } from "../ui/tokens";

export function BotAvatar({ bot, size = 40 }: { bot: BotRecord; size?: number }) {
  const { accent, kind, value } = bot.avatar;
  return <View style={{ width: size, height: size, borderRadius: size * 0.32, borderWidth: 1,
    borderColor: alphaHex(accent, 0.55), backgroundColor: alphaHex(accent, 0.14),
    justifyContent: "center", alignItems: "center", flexShrink: 0 }}>
    {kind === "icon" ? <Icon name={value} size={size * 0.52} color={accent} />
      : <Text numberOfLines={1} style={{ color: accent, fontSize: size * 0.46, fontWeight: "700" }}>{value}</Text>}
  </View>;
}

export function BotIdentity({ bot, theme, roleLines = 2 }: { bot: BotRecord; theme: PluginTheme; roleLines?: number }) {
  return <View style={{ ...row, flexGrow: 1, flexShrink: 1, minWidth: 0, flexWrap: "nowrap" }}>
    <BotAvatar bot={bot} />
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
