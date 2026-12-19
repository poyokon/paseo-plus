import { useComposer, useNewWorkspace, usePaseo, type PluginHostProps } from "@getpaseo/plugin/client";
import { Action, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { Button, SearchField } from "../ui/primitives";
import { fieldStyle, font, radius, space } from "../ui/tokens";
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
  const [query, setQuery] = useState("");
  const [localDraft, setLocalDraft] = useState("");
  const [mode, setMode] = useState<"open" | "send">("open");
  const sending = !!composer || mode === "send";
  const prompt = composer?.prompt ?? localDraft;
  const locked = useRef(false);
  const live = useRef<{ prompt?: string; hostId: string | null } | null>(null);
  useLayoutEffect(() => {
    live.current = { prompt, hostId: store.error ? null : store.hostId };
    return () => { live.current = null; };
  }, [prompt, store.hostId, store.error]);

  if (store.error || store.hostId !== host.id || !store.bots.length) return null;
  const needle = query.trim().toLowerCase();
  const bots = visible ? sortBots(store.bots).filter(bot =>
    [bot.name, bot.roleTitle].some(text => text.toLowerCase().includes(needle))) : [];
  const empty = sending && !prompt.trim();

  async function start(id: string, name: string) {
    if (locked.current || empty) return;
    locked.current = true;
    setBusy(id);
    let sent = false;
    try {
      await launchBot({
        id, hostId: host.id, botHostId: store.hostId, ensure: store.ensure,
        current: () => live.current?.hostId === host.id,
        message: sending ? {
          text: prompt,
          draft: () => live.current?.prompt ?? "",
          clear: () => composer ? composer.setPrompt("") : setLocalDraft(""),
          async send(agentId, text) {
            const hostId = host.id;
            await paseo.agents.ref({ kind: "agent", id: agentId, hostId, key: JSON.stringify([hostId, agentId]) }).send(text);
            sent = true;
            toast.show(`文字已发送给 ${name}`, { variant: "success" });
          },
        } : undefined,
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

  function show(next: "open" | "send") {
    if (locked.current) return;
    setQuery("");
    setMode(next);
    setVisible(true);
  }

  const composerButton = <Button theme={theme} variant="ghost" size={layout.compact ? "default" : "sm"}
    icon="Bot" label="发给 Bot" disabled={!!busy} onPress={() => show("send")} />;

  return <>
    {composer ? composerButton : layout.compact ?
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-evenly",
        backgroundColor: theme.colors.surface1, borderRadius: radius.large, minHeight: 56 }}>
        <Button theme={theme} variant="ghost" icon="MessageCircle" label="Bot 会话"
          disabled={!!busy} onPress={() => show("open")} />
        <View style={{ width: 1, height: 20, backgroundColor: theme.colors.border }} />
        {composerButton}
      </View> :
      <Action icon="Bot" title="Bot 会话" disabled={!!busy} onPress={() => show("open")} />}
    {visible && <Modal open title={sending ? "发给 Bot" : "Bot 会话"}
      onOpenChange={open => { if (!locked.current) setVisible(open); }}>
      <Modal.Content>
        {sending && <View style={{ gap: space.sm }}>
          {composer ? <View style={{ backgroundColor: theme.colors.surface2, padding: space.md, borderRadius: radius.medium }}>
            <Text style={{ color: empty ? theme.colors.foregroundMuted : theme.colors.foreground }}>
              {empty ? "请先在输入框中填写消息。" : prompt}
            </Text>
          </View> : <TextInput multiline editable={!busy} value={localDraft} onChangeText={setLocalDraft}
            accessibilityLabel="Bot 消息" placeholder="输入要发送给 Bot 的文字" placeholderTextColor={theme.colors.foregroundMuted}
            style={{ ...fieldStyle(theme), minHeight: 80, maxHeight: 160, textAlignVertical: "top" }} />}
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>
            {composer ? "仅发送文字，不包含附件。原输入框回车仍会创建普通会话。" : "仅发送这里的文字，工作区草稿保持不变。"}
          </Text>
        </View>}
        <SearchField theme={theme} value={query} onChangeText={setQuery} editable={!busy}
          placeholder="搜索名称或角色" accessibilityLabel="搜索 Bot 名称或角色" />
        <View>
          {!bots.length && <Text style={{ color: theme.colors.foregroundMuted, padding: space.md }}>未找到匹配的 Bot</Text>}
          {bots.map((bot, index) => <View key={bot.id} style={{ flexDirection: "row", alignItems: "center",
            gap: space.md, paddingVertical: space.sm, minHeight: 56, borderTopWidth: index ? 1 : 0, borderColor: theme.colors.border }}>
            <BotAvatar bot={bot} size={32} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontWeight: "600" }}>{bot.name}</Text>
              {!!bot.roleTitle && <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>{bot.roleTitle}</Text>}
            </View>
            <Button theme={theme} size={layout.compact ? "default" : "sm"} label={sending ? "发送" : "打开"} icon={sending ? "Send" : "MessageCircle"}
              accessibilityLabel={sending ? `仅发送文字给 ${bot.name}` : `打开 ${bot.name} 会话`}
              disabled={!!busy || empty} busy={busy === bot.id} onPress={() => void start(bot.id, bot.name)} />
          </View>)}
        </View>
      </Modal.Content>
    </Modal>}
  </>;
}
