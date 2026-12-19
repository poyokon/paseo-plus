import { useLayoutEffect, useSyncExternalStore } from "react";
import type { BotLauncher } from "./launch";
import type { PluginClientContext, PluginScreenProps } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { BotsSection } from "./sidebar-section";
import { BotTopicDraft } from "./draft";
import { useBotsPreviewHost } from "./layout-preview";
import { Button, Notice, row } from "../ui/primitives";
import { useBots } from "./store";

const subscribeEmpty = () => () => {};
const emptySnapshot = () => 0;

type BotsScreenProps = PluginScreenProps & { launcher?: BotLauncher } &
  Pick<PluginClientContext, "openScreen" | "openSettings" | "composers"> &
  Partial<Pick<PluginClientContext, "workspaceLayout">>;

export function BotsScreen({ host, params, theme, navigation, launcher, openScreen, openSettings, composers }: BotsScreenProps) {
  const store = useBots();
  const preview = useBotsPreviewHost() || store.layoutPreview;
  useSyncExternalStore(launcher?.subscribe ?? subscribeEmpty, launcher?.snapshot ?? emptySnapshot);
  useLayoutEffect(() => {
    if (preview || !navigation || !params.launch) return;
    const target = launcher?.take(params.launch, host.id);
    if (target) navigation.openAgent(target);
  }, [launcher, navigation, params.launch, host.id, preview]);
  if (preview) return <Notice theme={theme} message="隔离预览使用示例数据，请从侧栏 Bots 操作。" />;
  const draft = params.botId && params.draftId && launcher?.getDraft(host.id, params.botId, params.draftId);
  if (draft && launcher) {
    return <BotTopicDraft key={draft.id} draft={draft} store={store} launcher={launcher} theme={theme} composers={composers}
      leave={() => openScreen({ screenId: "bots" })}
      open={navigation && (agentId => { launcher.leave(); navigation.openAgent({ agentId, serverId: host.id }); })} />;
  }
  const key = JSON.stringify([host.id, params.botId, params.action, params.agentId]);
  return <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
    contentContainerStyle={{ padding: 16, gap: 12, width: "100%", maxWidth: 720, alignSelf: "center" }}>
    <Text accessibilityRole="header" style={{ color: theme.colors.foreground, fontSize: 20, fontWeight: "700" }}>Bot 管理台</Text>
    {launcher?.recoveries(host.id).map(entry => {
      const name = store.bots.find(bot => bot.id === entry.botId)?.name ?? "Bot";
      return <View key={entry.id} style={{ ...row, flexWrap: "wrap" }}>
        <Button theme={theme} icon={entry.completed ? "Check" : "FileText"}
          label={entry.completed ? `${name} · 查看首发回执` : `${name} · 恢复草稿`}
          onPress={() => launcher.showDraft(entry)} />
      </View>;
    })}
    <BotsSection key={key} theme={theme} store={store} openScreen={openScreen} openDraft={launcher?.openDraft}
      open={navigation && ((agentId, serverId) => {
        launcher?.leave();
        navigation.openAgent({ agentId, serverId });
      })}
      management={{ action: params.action, agentId: params.agentId, openSettings: () => openSettings("bots") }} />
  </ScrollView>;
}
