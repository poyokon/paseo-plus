import { useLayoutEffect, useSyncExternalStore } from "react";
import type { BotLauncher } from "./launch";
import type { PluginClientContext, PluginScreenProps } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { View, useWindowDimensions } from "react-native";
import { useBotsTitle } from "./panel-header";
import { BotsPanel } from "./panel";
import { Button, Notice, row } from "../ui/primitives";
import { useBots } from "./store";

type BotsScreenProps = PluginScreenProps & { launcher: BotLauncher } &
  Pick<PluginClientContext, "openScreen" | "openSettings" | "composers"> &
  Partial<Pick<PluginClientContext, "workspaceLayout">>;

function BotsSkeleton({ theme, layout }: Pick<BotsScreenProps, "theme" | "layout">) {
  const { width } = useWindowDimensions();
  const { surface0, surface1, surface2 } = theme.colors;
  const compact = layout.compact || width < 600;
  return <View testID="bots-loading" accessible accessibilityLabel="正在加载 Bots" style={{ flex: 1, flexDirection: "row", backgroundColor: surface0 }}>
    <View style={{ width: compact ? "100%" : Math.min(320, width - 400), padding: 16, gap: 18, backgroundColor: surface1 }}>
      <View style={{ width: 70, height: 22, borderRadius: 6, backgroundColor: surface2 }} />
      <View style={{ height: 36, borderRadius: 10, backgroundColor: surface2 }} />
      {[112, 88, 128, 96].map(size => <View key={size} style={{ flexDirection: "row", gap: 10, alignItems: "center" }}>
        <View style={{ width: 24, height: 24, borderRadius: 12, backgroundColor: surface2 }} />
        <View style={{ width: size, height: 13, borderRadius: 6, backgroundColor: surface2 }} />
      </View>)}
    </View>
    {!compact && <View style={{ flex: 1, padding: 20, justifyContent: "space-between" }}>
      <View style={{ height: 24, width: 148, backgroundColor: surface1, borderRadius: 8 }} />
      <View style={{ height: 96, width: "100%", maxWidth: 820, alignSelf: "center", backgroundColor: surface1, borderRadius: 20 }} />
    </View>}
  </View>;
}

export function BotsScreen(props: BotsScreenProps) {
  const { launcher, navigation, params: { upstreamRequest } } = props;
  const toast = useToast();
  useLayoutEffect(() => {
    if (!upstreamRequest) return;
    const ref = launcher.takeUpstream(upstreamRequest);
    if (!ref) return;
    const { hostId: serverId, id: agentId } = ref;
    async function open() {
      if (!navigation) throw new Error("Navigation unavailable");
      await navigation.openAgent({ serverId, agentId });
    }
    void open().catch(() => toast.error("无法打开会话，请检查主机连接后重试"));
  }, [launcher, navigation, upstreamRequest, toast]);
  return <HostScreen key={props.host.id} {...props} />;
}

function HostScreen({ host, params, layout, theme, navigation, launcher, openSettings, composers }: BotsScreenProps) {
  const title = useBotsTitle(host);
  const store = useBots();
  useSyncExternalStore(launcher.subscribe, launcher.snapshot);
  const owner = store.bots.find(bot => bot.id === params.botId);
  const sync = !store.error && store.hostId === host.id && host.id === params.hostId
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
  if (params.hostId && params.hostId !== host.id) {
    return <Notice theme={theme} message="此话题属于其他宿主">
      <Button theme={theme} label="返回 Bots" onPress={() => launcher.openScreen({ screenId: "bots" })} />
    </Notice>;
  }
  if (store.loading) return <BotsSkeleton theme={theme} layout={layout} />;
  if (store.error || store.hostId !== host.id) {
    return <Notice theme={theme} message={store.error || "Bot 列表与当前宿主不匹配"}>
      <Button theme={theme} label="重新加载 Bots" onPress={store.retry} />
    </Notice>;
  }
  const draft = params.botId && params.draftId ? launcher.getDraft(host.id, params.botId, params.draftId) : undefined;
  if (draft && waiting && !owner) return <Notice theme={theme} message="正在等待宿主同步新 Bot…" />;
  if ((params.draftId && (!draft || !owner)) || (params.chatId && (!params.hostId || !owner))) {
    return <Notice theme={theme} message="草稿或话题链接已失效">
      <Button theme={theme} label="返回 Bots" onPress={() => launcher.openScreen({ screenId: "bots" })} />
    </Notice>;
  }
  const editor = ["create", "adopt", "edit"].includes(params.action ?? "") ? params.action : undefined;
  return <BotsPanel title={title} key={JSON.stringify([host.id, params.requestId, editor])}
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
          label={entry.completed ? `${name} · 查看首发回执` : entry.fork ? `${name} · 恢复分叉草稿` : `${name} · 恢复草稿`}
          onPress={() => launcher.showDraft(entry)} />
      </View>;
    })}
  </BotsPanel>;
}
