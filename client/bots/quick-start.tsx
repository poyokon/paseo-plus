import { useComposer, useNewWorkspace, usePaseo, type PluginHostProps } from "@getpaseo/plugin/client";
import { Combobox, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { Button, row } from "../ui/primitives";
import { space } from "../ui/tokens";
import { launchBot, type BotLauncher } from "./launch";
import { formatBotRpcError, sortBots } from "./model";
import { useBots } from "./store";

type Props = PluginHostProps & { launcher: BotLauncher };

export function BotShortcuts(props: Props) {
  const workspace = useNewWorkspace();
  if (workspace.host.id !== props.host.id) return null;
  return <BotActions key={props.host.id} {...props} />;
}

export function BotComposer(props: Props) {
  const composer = useComposer();
  if (composer.context !== "new-workspace") return null;
  return <BotActions key={props.host.id} {...props} composer={composer} />;
}

function BotActions({ host, theme, launcher, composer }: Props & { composer?: ReturnType<typeof useComposer> }) {
  const store = useBots();
  const paseo = usePaseo();
  const toast = useToast();
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const locked = useRef(false);
  const live = useRef<{ prompt?: string; hostId: string | null } | null>(null);
  useLayoutEffect(() => {
    live.current = { prompt: composer?.prompt, hostId: store.error ? null : store.hostId };
    return () => { live.current = null; };
  }, [composer?.prompt, store.hostId, store.error]);

  if (store.error || store.hostId !== host.id || !store.bots.length) return null;
  const bots = sortBots(store.bots);
  const empty = composer && !composer.prompt.trim();

  async function start(id: string, name: string) {
    if (locked.current || empty) return;
    locked.current = true;
    setBusy(id);
    let sent = false;
    try {
      await launchBot({
        id, hostId: host.id, botHostId: store.hostId, ensure: store.ensure,
        current: () => live.current?.hostId === host.id,
        message: composer && {
          text: composer.prompt,
          draft: () => live.current?.prompt ?? "",
          clear: () => composer.setPrompt(""),
          async send(agentId, text) {
            const hostId = host.id;
            await paseo.agents.ref({ kind: "agent", id: agentId, hostId, key: JSON.stringify([hostId, agentId]) }).send(text);
            sent = true;
            toast.show(`文字已发送给 ${name}`, { variant: "success" });
          },
        },
        open: launcher.open,
      });
      setVisible(false);
    } catch (error) {
      toast.show(sent ? "文字已发送，请从侧栏打开 Bot 会话" : formatBotRpcError(error), { variant: "error" });
    } finally {
      locked.current = false;
      setBusy(null);
    }
  }

  if (!composer) {
    return <Combobox title="Bot" icon="Bot" value={null} disabled={!!busy}
      search={async ({ query }) => {
        const needle = query.trim().toLowerCase();
        return bots.filter(bot => [bot.name, bot.roleTitle].some(text => text?.toLowerCase().includes(needle)))
          .map(bot => ({ id: bot.id, label: bot.name, description: bot.roleTitle || undefined }));
      }}
      onSelect={({ item }) => start(item.id, item.label)} />;
  }

  return <View style={row}>
    <Button theme={theme} size="sm" variant="ghost" icon="Bot" label="发给 Bot"
      disabled={!!busy} onPress={() => setVisible(true)} />
    {visible && <Modal open title="仅发送文字给 Bot"
      onOpenChange={open => { if (!locked.current) setVisible(open); }}>
      <Modal.Content>
        <View style={{ gap: space.md }}>
          <Text style={{ color: theme.colors.foreground }} numberOfLines={4}>
            {empty ? "请先在输入框中填写消息。" : composer.prompt}
          </Text>
          <Text style={{ color: theme.colors.foreground }}>不发送附件。原输入框的回车键仍会创建普通会话。</Text>
          <View style={row}>
            {bots.map(({ id, name }) => <Button key={id} theme={theme} size="sm" icon="Send"
              label={`发送给 ${name}`} accessibilityLabel={`仅发送文字给 ${name}`}
              disabled={!!busy || empty} busy={busy === id} onPress={() => void start(id, name)} />)}
          </View>
        </View>
      </Modal.Content>
    </Modal>}
  </View>;
}
