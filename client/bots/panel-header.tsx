import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { BotActivity } from "./activity";
import { BOTS_SCREEN_ID, type BotLauncher } from "./launch";
import { useBots } from "./store";

type Props = PluginSidebarItemProps & { launcher: BotLauncher };

export function BotsSidebarItem({ theme, launcher, currentScreen }: Props) {
  const store = useBots();
  const onBots = currentScreen?.screenId === BOTS_SCREEN_ID;
  function openPanel() {
    const origin = (globalThis as { document?: { activeElement?: unknown } }).document?.activeElement;
    launcher.openScreen({ screenId: BOTS_SCREEN_ID, params: {} }, origin);
  }
  return <SidebarRow id="bots" icon="Bot" label="Bots" active={onBots} onPress={openPanel}
    trailing={store.error ? <BotActivity theme={theme} tone="danger" /> : undefined} />;
}
