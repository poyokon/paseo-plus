import { useComposer, useNewWorkspace, usePaseo, type PluginHostProps } from "@getpaseo/plugin/client";
import { Combobox, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { Button } from "../ui/primitives";
import { font, radius, space } from "../ui/tokens";
import { BotAvatar } from "./identity";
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

function BotActions({ host, theme, layout, launcher, composer }: Props & { composer?: ReturnType<typeof useComposer> }) {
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
    return <Combobox title="快捷会话" icon="Bot" value={{ id: "", label: layout.compact ? "选择 Bot" : "Bot" }} disabled={!!busy}
      search={async ({ query }) => {
        const needle = query.trim().toLowerCase();
        return bots.filter(bot => [bot.name, bot.roleTitle].some(text => text?.toLowerCase().includes(needle)))
          .map(bot => ({ id: bot.id, label: bot.name, description: bot.roleTitle || undefined }));
      }}
      onSelect={({ item }) => start(item.id, item.label)} />;
  }

  return <>
    <Button theme={theme} size="sm" variant="ghost" icon="Bot" label="发给 Bot"
      disabled={!!busy} onPress={() => setVisible(true)} />
    {visible && <Modal open title="仅发送文字给 Bot"
      onOpenChange={open => { if (!locked.current) setVisible(open); }}>
      <Modal.Content>
        <View style={{ gap: space.md }}>
          <View style={{ backgroundColor: theme.colors.surface2, padding: space.md, borderRadius: radius.medium }}>
            <Text style={{ color: empty ? theme.colors.foregroundMuted : theme.colors.foreground }} numberOfLines={4}>
              {empty ? "请先在输入框中填写消息。" : composer.prompt}
            </Text>
          </View>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>
            仅发送上方文字，不包含附件。原输入框回车仍会创建普通会话。
          </Text>
          <ScrollView style={{ maxHeight: 280 }}>
            {bots.map(bot => <View key={bot.id} style={{ flexDirection: "row", alignItems: "center",
              gap: space.md, paddingHorizontal: space.sm, minHeight: 52 }}>
              <BotAvatar bot={bot} size={32} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontWeight: "600" }}>{bot.name}</Text>
                {!!bot.roleTitle && <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>{bot.roleTitle}</Text>}
              </View>
              <Button theme={theme} size="sm" label="发送" icon="Send" accessibilityLabel={`仅发送文字给 ${bot.name}`}
                disabled={!!busy || empty} busy={busy === bot.id} onPress={() => void start(bot.id, bot.name)} />
            </View>)}
          </ScrollView>
        </View>
      </Modal.Content>
    </Modal>}
  </>;
}
