import type { PluginAgentPanelProps, PluginOpenScreenInput } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { boundBotId } from "../../shared/bots";
import { Button, Notice } from "../ui/primitives";
import { useBotAgent } from "./inbox-pane";
import { BotProfile } from "./inspector-pane";
import { BOTS_SCREEN_ID } from "./sidebar-section";
import { useBots } from "./store";

export function BotAgentPanel({ params, theme, host, openScreen }: PluginAgentPanelProps & {
  openScreen(input: PluginOpenScreenInput): void;
}) {
  const store = useBots();
  const agent = useBotAgent(params.agentId, host.id);
  const bot = store.hostId === host.id ? store.bots.find((entry) =>
    entry.activeAgentId === params.agentId || entry.threads.some(({ agentId }) => agentId === params.agentId) ||
    Boolean(agent && boundBotId(agent) === entry.id)) : undefined;
  return <ScrollView contentContainerStyle={{ padding: 14, gap: 10 }}>
    {store.loading || store.error ? <Notice theme={theme} message={store.error ?? "正在加载 Bot 档案…"} />
      : bot ? <>
        <BotProfile bot={bot} theme={theme} />
        <Button theme={theme} label="回到 Bot 聊天室" variant="primary"
          onPress={() => openScreen({ screenId: BOTS_SCREEN_ID, params: { botId: bot.id } })} />
      </> : <Button theme={theme} label="收编当前会话为 Bot" icon="Sparkles" disabled={store.hostId !== host.id}
        onPress={() => openScreen({ screenId: BOTS_SCREEN_ID, params: { action: "adopt", agentId: params.agentId } })} />}
  </ScrollView>;
}
