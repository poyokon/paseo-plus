import { botsSettings } from "../../shared/bots";
import { useSettings, useHosts, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { BotActivity } from "./activity";
import { BOTS_SCREEN_ID, type BotLauncher } from "./launch";
import { useBots } from "./store";

type Props = PluginSidebarItemProps & { launcher: BotLauncher };

export function useBotsTitle(host: Props["host"]) {
  const hosts = useHosts();
  if (hosts.length < 2) return "Bots";
  const name = hosts.find(item => item.serverId === host.id)?.label.trim() || host.label?.trim() || host.id;
  const duplicate = hosts.some(item => item.serverId !== host.id && item.label.trim() === name);
  return "Bots · " + name + (duplicate ? " (" + host.id + ")" : "");
}

export function BotsSidebarItem({ theme, launcher, currentScreen, host }: Props) {
  const title = useBotsTitle(host);
  const store = useBots();
  const settings = useSettings(botsSettings);
  if (settings.status === "ready" && settings.values.hideSidebarEntry) return null;
  const onBots = currentScreen?.screenId === BOTS_SCREEN_ID && (!currentScreen.params?.hostId || currentScreen.params.hostId === host.id);
  function openPanel() {
    const origin = (globalThis as { document?: { activeElement?: unknown } }).document?.activeElement;
    launcher.openScreen({ screenId: BOTS_SCREEN_ID, params: title === "Bots" ? {} : { hostId: host.id } }, origin);
  }
  return <SidebarRow icon="Bot" label={title} active={onBots} onPress={openPanel}
    trailing={store.error ? <BotActivity theme={theme} tone="danger" /> : undefined} />;
}
