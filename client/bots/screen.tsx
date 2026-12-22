import { useLayoutEffect, useSyncExternalStore } from "react";
import type { BotLauncher } from "./launch";
import type { PluginClientContext, PluginScreenProps } from "@getpaseo/plugin/client";
import { View } from "react-native";
import { BotsPanel } from "./panel";
import { useBotsPreviewHost } from "./layout-preview";
import { Button, Notice, row } from "../ui/primitives";
import { useBots } from "./store";

type BotsScreenProps = PluginScreenProps & { launcher?: BotLauncher } &
  Pick<PluginClientContext, "openScreen" | "openSettings" | "composers"> &
  Partial<Pick<PluginClientContext, "workspaceLayout">>;

export function BotsScreen(props: BotsScreenProps) {
  const preview = useBotsPreviewHost();
  if (preview || !props.launcher) return <Notice theme={props.theme} message="隔离预览使用示例数据，请从侧栏 Bots 操作。" />;
  return <HostScreen key={props.host.id} {...props} launcher={props.launcher} />;
}

function HostScreen({ host, params, layout, theme, navigation, launcher, openSettings, composers }: BotsScreenProps & { launcher: BotLauncher }) {
  const store = useBots();
  useSyncExternalStore(launcher.subscribe, launcher.snapshot);
  const owner = store.bots.find(bot => bot.id === params.botId);
  const sync = !store.error && !store.layoutPreview && store.hostId === host.id && host.id === params.hostId
    ? launcher.pendingSync(host.id, params.botId, params.chatId) : undefined;
  const observed = !!owner && (!params.chatId || owner.activeAgentId === params.chatId ||
    owner.threads.some(thread => thread.agentId === params.chatId));
  const waiting = !!sync && !observed && sync.expires > Date.now();
  useLayoutEffect(() => {
    if (!sync) return;
    if (!waiting) return launcher.finishSync(sync);
    const timer = setTimeout(() => launcher.finishSync(sync), Math.max(0, sync.expires - Date.now()));
    return () => clearTimeout(timer);
  }, [sync, waiting, launcher]);
  if (store.layoutPreview) return <Notice theme={theme} message="隔离预览使用示例数据，请从侧栏 Bots 操作。" />;
  if (params.hostId && params.hostId !== host.id) {
    return <Notice theme={theme} message="此话题属于其他宿主">
      <Button theme={theme} label="返回 Bots" onPress={() => launcher.openScreen({ screenId: "bots" })} />
    </Notice>;
  }
  if (store.error || store.hostId !== host.id) {
    return <Notice theme={theme} message={store.error || "正在等待当前宿主的 Bot 列表…"} />;
  }
  const draft = params.botId && params.draftId ? launcher.getDraft(host.id, params.botId, params.draftId) : undefined;
  if (draft && waiting && !owner) return <Notice theme={theme} message="正在等待宿主同步新 Bot…" />;
  if ((params.draftId && (!draft || !owner)) || (params.chatId && (!params.hostId || !owner))) {
    return <Notice theme={theme} message="草稿或话题链接已失效">
      <Button theme={theme} label="返回 Bots" onPress={() => launcher.openScreen({ screenId: "bots" })} />
    </Notice>;
  }
  const editor = ["create", "adopt", "edit"].includes(params.action ?? "") ? params.action : undefined;
  return <BotsPanel key={JSON.stringify([host.id, params.requestId, editor])}
    launcher={launcher} theme={theme} store={store} initialId={params.botId} chatId={params.chatId} awaitingTopic={waiting && !!params.chatId} draft={draft}
    composers={composers} compactLayout={layout.compact} action={params.action} agentId={params.agentId} settings={() => openSettings("bots")}
    createTopic={bot => launcher.openDraft(host.id, bot.id, bot.runtime, "", true,
      bot.id === params.botId && observed ? params.chatId : undefined)}
    openWorkspace={navigation && (workspaceId => navigation.openWorkspace({ workspaceId, serverId: host.id }))}
    open={navigation && (agentId => {
      launcher.leave();
      navigation.openAgent({ agentId, serverId: host.id });
    })}>
    {launcher.recoveries(host.id).filter(entry => entry !== draft && store.bots.some(bot => bot.id === entry.botId)).map(entry => {
      const name = store.bots.find(bot => bot.id === entry.botId)?.name ?? "Bot";
      return <View key={entry.id} style={{ ...row, flexWrap: "wrap" }}>
        <Button theme={theme} icon={entry.completed ? "Check" : "FileText"}
          label={entry.completed ? `${name} · 查看首发回执` : `${name} · 恢复草稿`}
          onPress={() => launcher.showDraft(entry)} />
      </View>;
    })}
  </BotsPanel>;
}
