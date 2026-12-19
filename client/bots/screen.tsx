import { useLayoutEffect } from "react";
import type { BotLauncher } from "./launch";
import type { PluginClientContext, PluginScreenProps } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { Text } from "react-native";
import { BotsSection } from "./sidebar-section";
import { useBots } from "./store";

type BotsScreenProps = PluginScreenProps & { launcher?: BotLauncher } &
  Pick<PluginClientContext, "openScreen" | "openSettings"> &
  Partial<Pick<PluginClientContext, "workspaceLayout">>;

export function BotsScreen({ host, params, theme, navigation, launcher, openScreen, openSettings }: BotsScreenProps) {
  const store = useBots();
  useLayoutEffect(() => {
    if (!navigation || !params.launch) return;
    const target = launcher?.take(params.launch, host.id);
    if (target) navigation.openAgent(target);
  }, [launcher, navigation, params.launch, host.id]);
  const key = JSON.stringify([host.id, params.botId, params.action, params.agentId]);
  return <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
    contentContainerStyle={{ padding: 16, gap: 12, width: "100%", maxWidth: 720, alignSelf: "center" }}>
    <Text style={{ color: theme.colors.foreground, fontSize: 20, fontWeight: "700" }}>Bot 管理台</Text>
    <BotsSection key={key} theme={theme} store={store} openScreen={openScreen}
      open={navigation && ((agentId, serverId) => navigation.openAgent({ agentId, serverId }))}
      management={{ action: params.action, agentId: params.agentId, openSettings: () => openSettings("bots") }} />
  </ScrollView>;
}
