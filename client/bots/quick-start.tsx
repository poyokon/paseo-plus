import { useComposer, useNewWorkspace, usePaseo, type PluginHostProps } from "@getpaseo/plugin/client";
import { Combobox, Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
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
  const [recipient, setRecipient] = useState<string | null>(null);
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
  const bots = sortBots(store.bots);
  const selected = bots.find(bot => bot.id === recipient);
  const matches = (search: string) => bots.filter(bot =>
    [bot.name, bot.roleTitle].some(text => text.toLowerCase().includes(search)));
  const empty = sending && !prompt.trim();

  async function start(id: string, name: string) {
    if (locked.current || empty || !bots.some(bot => bot.id === id)) return;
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
      setRecipient(null);
      if (sent) toast.show(`文字已发送给 ${name}`, { variant: "success" });
    } catch (error) {
      if (sent) {
        setVisible(false);
        setRecipient(null);
        toast.show("文字已发送，请从侧栏打开 Bot 会话", { variant: "warning" });
      } else {
        toast.show(formatBotRpcError(error), { variant: "error" });
      }
    } finally {
      locked.current = false;
      setBusy(null);
    }
  }

  const { colors } = theme;
  const sendButton = selected && <Pressable accessibilityRole="button"
    accessibilityLabel={`仅发送文字给 ${selected.name}`} accessibilityState={{ busy: !!busy, disabled: !!busy || empty }}
    disabled={!!busy || empty} onPress={() => void start(selected.id, selected.name)}
    style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", flexShrink: 1, minWidth: 0,
      gap: space.xs, paddingHorizontal: space.sm, minHeight: layout.compact ? 44 : 28, borderRadius: radius.medium,
      backgroundColor: colors.surface2, opacity: pressed || busy || empty ? 0.55 : 1 })}>
    <Icon name="Send" size={14} color={colors.foreground} />
    <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: font.small, flexShrink: 1 }}>
      {busy ? "发送中…" : `发文字给 ${selected.name}`}
    </Text>
  </Pressable>;

  if (!layout.compact) {
    const picker = <Combobox title={composer ? "发给 Bot" : "Bot 会话"} icon={composer ? "Send" : "Bot"}
      value={null} disabled={!!busy}
      search={async ({ query }) => matches(query.trim().toLowerCase()).map(bot => ({
        id: bot.id, label: bot.name, description: bot.roleTitle || undefined,
      }))}
      onSelect={({ item }) => {
        if (locked.current) return;
        if (!composer) return start(item.id, item.label);
        setRecipient(item.id);
      }} />;
    if (!composer || !selected) return picker;
    return <View style={{ flexDirection: "row", alignItems: "center", maxWidth: 220 }}>
      {sendButton}
      <Pressable accessibilityRole="button" accessibilityLabel="取消选择 Bot" disabled={!!busy}
        style={{ width: 28, height: 28, alignItems: "center", justifyContent: "center" }} onPress={() => setRecipient(null)}>
        <Icon name="X" size={14} color={colors.foregroundMuted} />
      </Pressable>
    </View>;
  }

  const results = matches(needle);
  return <View style={{ backgroundColor: colors.surface1, borderRadius: radius.large }}>
    <View style={{ flexDirection: "row" }}>
      {(["open", "send"] as const).map(action => {
        const label = action === "open" ? "Bot 会话" : "写给 Bot";
        const active = visible && mode === action;
        return <Pressable key={action} accessibilityRole="button" accessibilityLabel={label}
          accessibilityState={{ disabled: !!busy, expanded: active }} disabled={!!busy}
          onPress={() => { setQuery(""); setMode(action); setVisible(!active); setRecipient(null); }}
          style={({ pressed }) => ({ flex: 1, minHeight: 48, flexDirection: "row", gap: space.sm,
            justifyContent: "center", alignItems: "center", opacity: pressed || busy ? 0.6 : 1 })}>
          <Icon name={action === "open" ? "Bot" : "Send"} color={colors.foreground} size={16} />
          <Text style={{ color: colors.foreground, fontSize: font.body }}>{label}</Text>
          <Icon name={active ? "ChevronUp" : "ChevronDown"} color={colors.foregroundMuted} size={12} />
        </Pressable>;
      })}
    </View>
    {visible && <View style={{ padding: space.sm, gap: space.sm }}>
      {selected ? <>
        <TextInput multiline editable={!busy} value={localDraft} onChangeText={setLocalDraft}
          accessibilityLabel="Bot 消息" placeholder="单独写给 Bot，不带入工作区草稿" placeholderTextColor={colors.foregroundMuted}
          style={{ ...fieldStyle(theme), height: 72, textAlignVertical: "top" }} />
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Button theme={theme} label="重选" variant="ghost" disabled={!!busy} onPress={() => setRecipient(null)} />
          {sendButton}
        </View>
      </> : <>
        <SearchField theme={theme} value={query} onChangeText={setQuery} editable={!busy}
          placeholder="搜索名称或角色" accessibilityLabel="搜索 Bot 名称或角色" />
        <ScrollView style={{ maxHeight: 120 }} keyboardShouldPersistTaps="handled">
          {!results.length && <Text style={{ color: colors.foregroundMuted, padding: space.sm }}>未找到匹配的 Bot</Text>}
          {results.map(bot => <Pressable key={bot.id} accessibilityRole="button" disabled={!!busy}
            accessibilityLabel={`${sending ? "选择" : "打开"} ${bot.name}`}
            onPress={() => sending ? setRecipient(bot.id) : void start(bot.id, bot.name)}
            style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", minHeight: 48,
              gap: space.sm, paddingHorizontal: space.sm, opacity: pressed ? 0.6 : 1 })}>
            <BotAvatar bot={bot} size={28} />
            <Text numberOfLines={1} style={{ color: colors.foreground, flexShrink: 1 }}>{bot.name}</Text>
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, flexShrink: 1, fontSize: font.small }}>{bot.roleTitle}</Text>
          </Pressable>)}
        </ScrollView>
      </>}
    </View>}
  </View>;
}
