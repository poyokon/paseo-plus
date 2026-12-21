import { useAgents, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { useBotsPreviewHost } from "./layout-preview";
import { botAgentIndicator, isBotAgentUnread, sidebarBotTopics } from "./model";
import { BOTS_SCREEN_ID } from "./sidebar-section";
import { useBotList } from "./store";
import { StatusDot, row } from "../ui/primitives";
import { alphaHex, font } from "../ui/tokens";

export function BotsSidebarItem(props: PluginSidebarItemProps) {
  const preview = useBotsPreviewHost();
  return preview ? null : <LiveBotsItem {...props} />;
}

function LiveBotsItem({ theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  const { snapshot, error } = useBotList();
  const ids = new Set(snapshot?.bots.flatMap(bot => sidebarBotTopics(bot).map(topic => topic.agentId)));
  const groups = useAgents({
    where: agent => agent.hostId === snapshot?.hostId && ids.has(agent.id),
    groupBy: agent => isBotAgentUnread(agent) || agent.attentionReason === "permission" ? "attention"
      : botAgentIndicator(agent).tone === "info" ? "running" : [],
  });
  if (snapshot?.layoutPreview) return null;
  const running = groups.find(group => group.key === "running")?.items.length ?? 0;
  const attention = groups.find(group => group.key === "attention")?.items.length ?? 0;
  const { colors } = theme;
  return <SidebarRow label="Bots" icon="Sparkles" active={currentScreen?.screenId === BOTS_SCREEN_ID}
    onPress={() => openScreen({ screenId: BOTS_SCREEN_ID })}
    trailing={error ? <StatusDot theme={theme} tone="danger" /> : <View style={row}>
      {running > 0 && <View style={{ ...row, gap: 4 }} accessibilityLabel={`${running} 个话题运行中`}>
        <StatusDot theme={theme} tone="success" />
        <Text style={{ color: colors.foregroundMuted, fontSize: font.small }}>{running}</Text>
      </View>}
      {attention > 0 && <Text accessibilityLabel={`${attention} 个话题需要关注`}
        style={{ color: colors.foreground, fontSize: font.small, fontWeight: "700", paddingHorizontal: 6,
          borderRadius: 10, backgroundColor: alphaHex(colors.statusWarning, 0.23) }}>{attention}</Text>}
    </View>} />;
}
