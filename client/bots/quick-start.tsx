import { useComposer, useNewWorkspace, usePaseo, type PluginHostProps } from "@getpaseo/plugin/client";
import { Action, Icon, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Button } from "../ui/primitives";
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
  if (props.layout.compact || composer.context !== "new-workspace") return null;
  return <BotActions key={props.host.id} {...props} composer={composer} />;
}

function BotActions({ host, theme, layout, launcher, composer }: Props & { composer?: ReturnType<typeof useComposer> }) {
  const store = useBots();
  const paseo = usePaseo();
  const toast = useToast();
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(false);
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
          },
        } : undefined,
        open: launcher.open,
      });
      setVisible(false);
      if (sent) toast.show(`文字已发送给 ${name}`, { variant: "success" });
    } catch (error) {
      if (sent) {
        setVisible(false);
        toast.show("文字已发送，请从侧栏打开 Bot 会话", { variant: "warning" });
      } else {
        toast.show(formatBotRpcError(error), { variant: "error" });
      }
    } finally {
      locked.current = false;
      setBusy(null);
    }
  }

  function show(next: "open" | "send") {
    if (locked.current) return;
    setQuery("");
    setExpanded(false);
    setMode(next);
    setVisible(true);
  }

  const { compact } = layout;
  const { colors } = theme;
  const isLongMessage = (text: string) => text.length > (compact ? 36 : 56) || /[\r\n]/.test(text);
  const canExpand = isLongMessage(prompt);
  const messageHeight = expanded && canExpand ? (compact ? 124 : 164) : 64;
  const longList = store.bots.length > 5;
  const List = longList ? ScrollView : View;
  const field = (label: string, value: string, update: (text: string) => void, multiline = false) =>
    <View style={{ justifyContent: "center" }}>
      <TextInput multiline={multiline} editable={!busy} value={value} onChangeText={text => {
        if (multiline && !isLongMessage(text)) setExpanded(false);
        update(text);
      }}
        autoCapitalize={multiline ? "sentences" : "none"} autoCorrect={multiline ? undefined : false} accessibilityLabel={label}
        placeholder={multiline ? "输入 Bot 消息" : "搜索名称或角色"} placeholderTextColor={colors.foregroundMuted}
        style={{ ...fieldStyle(theme), minWidth: 0, paddingLeft: multiline ? space.md : 36, paddingRight: 64, ...(multiline ? { height: messageHeight, textAlignVertical: "top" } : {}) }} />
      {!multiline && <View pointerEvents="none" style={{ position: "absolute", left: space.md }}>
        <Icon name="Search" size={16} color={colors.foregroundMuted} />
      </View>}
      {!!value && <View style={{ position: "absolute", right: space.lg }}>
        <Button theme={theme} icon="X" label="" variant="ghost" disabled={!!busy}
          accessibilityLabel={multiline ? "清空 Bot 消息" : "清空搜索"} onPress={() => { if (multiline) setExpanded(false); update(""); }} />
      </View>}
    </View>;

  return <>
    {composer ? <Action icon="Send" title="发给 Bot" disabled={!!busy} onPress={() => show("send")} /> : compact ?
      <View style={{ flexDirection: "row", backgroundColor: colors.surface1, borderRadius: radius.large }}>
        {(["open", "send"] as const).map(action => {
          const label = action === "open" ? "Bot 会话" : "写给 Bot";
          return <Pressable key={action} accessibilityRole="button" accessibilityLabel={label}
            accessibilityState={{ disabled: !!busy }} disabled={!!busy} onPress={() => show(action)}
            style={({ pressed }) => ({ flex: 1, minWidth: 0, minHeight: 56, flexDirection: "row", gap: space.sm,
              justifyContent: "center", alignItems: "center", opacity: pressed || busy ? 0.6 : 1 })}>
            <Icon name={action === "open" ? "Bot" : "Send"} color={colors.foreground} size={16} />
            <Text style={{ color: colors.foreground, fontSize: font.body }}>{label}</Text>
          </Pressable>;
        })}
        <View pointerEvents="none" style={{ position: "absolute", left: "50%", top: 16, height: 24,
          width: 1, backgroundColor: colors.foregroundMuted, opacity: 0.45 }} />
      </View> :
      <Action icon="Bot" title="Bot 会话" disabled={!!busy} onPress={() => show("open")} />}
    {visible && <Modal open title={sending ? (composer ? "发给 Bot" : "写给 Bot") : "Bot 会话"}
      onOpenChange={open => { if (!locked.current) setVisible(open); }}>
      <Modal.Content scrollable={!longList}
        contentContainerStyle={{ padding: compact ? space.md : space.lg, gap: space.sm }}>
        {!sending && !compact && <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
          <Icon name="Send" size={16} color={colors.foregroundMuted} />
          <Text style={{ flexShrink: 1, color: colors.foregroundMuted, fontSize: font.small }}>
            要发送工作区草稿，请点输入框工具栏里的纸飞机图标。
          </Text>
        </View>}
        {sending && <View style={{ gap: space.sm }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
            <Text style={{ flex: 1, color: colors.foreground, fontSize: font.small }}>
              {composer ? "与工作区草稿同步，仅发送文字，不含附件。" : "单独写给 Bot，不带入工作区草稿。"}
            </Text>
            {canExpand && <Button theme={theme} size={compact ? "default" : "sm"} variant="ghost" disabled={!!busy}
              expanded={expanded} label={expanded ? "收起" : "展开"} icon={expanded ? "ChevronUp" : "ChevronDown"}
              accessibilityLabel={expanded ? "收起消息编辑框" : "展开消息编辑框"}
              onPress={() => setExpanded(current => !current)} />}
          </View>
          {field("Bot 消息", prompt, composer ? text => composer.setPrompt(text) : setLocalDraft, true)}
        </View>}
        {field("搜索 Bot 名称或角色", query, setQuery)}
        <List {...(longList ? { style: { flex: 1 }, keyboardShouldPersistTaps: "handled" as const } : {})}>
          {!bots.length && <Text style={{ color: theme.colors.foregroundMuted, padding: space.md }}>未找到匹配的 Bot</Text>}
          {bots.map((bot, index) => <View key={bot.id} style={{ flexDirection: "row", alignItems: "center",
            gap: space.md, paddingVertical: compact ? 3 : space.sm, minHeight: compact ? 52 : 56, borderTopWidth: index ? 1 : 0, borderColor: theme.colors.border }}>
            <BotAvatar bot={bot} size={32} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontWeight: "600" }}>{bot.name}</Text>
              {!!bot.roleTitle && <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>{bot.roleTitle}</Text>}
            </View>
            <Button theme={theme} size={layout.compact ? "default" : "sm"} label={sending ? "发送" : "打开"} icon={sending ? "Send" : "MessageCircle"}
              accessibilityLabel={sending ? `仅发送文字给 ${bot.name}` : `打开 ${bot.name} 会话`}
              disabled={!!busy || empty} busy={busy === bot.id} onPress={() => void start(bot.id, bot.name)} />
          </View>)}
        </List>
      </Modal.Content>
    </Modal>}
  </>;
}
