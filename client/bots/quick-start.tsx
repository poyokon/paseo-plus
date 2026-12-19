import { useComposer, useNewWorkspace, usePaseo, type PluginHostProps } from "@getpaseo/plugin/client";
import { Combobox, Modal, Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { getOpenBotThreads } from "../../shared/bots";
import { Button, row } from "../ui/primitives";
import { fieldStyle, font, radius, space } from "../ui/tokens";
import { BotAvatar } from "./identity";
import { launchBot, type BotLauncher, type TopicDraft, type TopicRuntime } from "./launch";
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
  const [choice, setChoice] = useState<{ draft: TopicDraft; text: string; runtime: TopicRuntime }>();
  const [busy, setBusy] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [recipient, setRecipient] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [localDraft, setLocalDraft] = useState("");
  const [mode, setMode] = useState<"open" | "send">("open");
  const sending = !!composer || (layout.compact && mode === "send");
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

  const clearSource = () => composer ? composer.setPrompt("") : setLocalDraft("");

  async function start(id: string, name: string, deliver = false) {
    if (locked.current || empty) return;
    const bot = bots.find(entry => entry.id === id);
    if (!bot) return;
    const draftTopic = () => {
      const text = deliver ? prompt : "";
      const draft = launcher.getActive(host.id, id) ??
        launcher.recoveries(host.id).find(item => item.botId === id && !item.completed);
      if (deliver && draft) {
        setChoice({ draft, text, runtime: bot.runtime });
        return;
      }
      launcher.openDraft(host.id, id, bot.runtime, text);
      if (deliver && live.current?.prompt === text) clearSource();
    };
    const opensDraft = !bot.activeAgentId && !getOpenBotThreads(bot).length;
    locked.current = true;
    setBusy(id);
    let sent = false;
    try {
      if (opensDraft || (deliver && (launcher.getActive(host.id, id) ||
          launcher.recoveries(host.id).some(item => item.botId === id && !item.completed)))) {
        setVisible(false);
        draftTopic();
        return;
      }
      await launchBot({
        id, hostId: host.id, botHostId: store.hostId, ensure: store.findAgent, draftTopic,
        current: () => live.current?.hostId === host.id,
        message: deliver ? {
          text: prompt,
          draft: () => live.current?.prompt ?? "",
          clear: clearSource,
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

  if (choice) return <Modal open title="已有 Bot 草稿" onOpenChange={open => { if (!open) setChoice(undefined); }}>
      <Modal.Content>
        <View style={{ gap: space.md }}>
          <Text style={{ color: theme.colors.foreground }}>可以打开已有草稿并保留来源文字，或把这段文字移入一份新草稿。</Text>
          <Text selectable style={{ color: theme.colors.foreground }}>{choice.text}</Text>
          <View style={{ ...row, flexWrap: "wrap" }}>
            <Button theme={theme} label="打开已有草稿" onPress={() => {
              const draft = launcher.getDraft(host.id, choice.draft.botId, choice.draft.id);
              setChoice(undefined);
              if (draft) launcher.showDraft(draft);
              else toast.show("已有草稿已关闭，来源文字仍保留", { variant: "error" });
            }} />
            <Button theme={theme} variant="primary" label="移到新草稿" onPress={() => {
              if (live.current?.hostId !== host.id || live.current.prompt !== choice.text) {
                setChoice(undefined);
                toast.show("来源文字已更改，请重新选择 Bot", { variant: "error" });
                return;
              }
              try {
                launcher.openDraft(host.id, choice.draft.botId, choice.runtime, choice.text, true);
                if (live.current?.prompt === choice.text) clearSource();
              } catch (error) {
                toast.show(formatBotRpcError(error, "无法移动文字"), { variant: "error" });
              }
              setChoice(undefined);
            }} />
          </View>
        </View>
      </Modal.Content>
    </Modal>;

  const { colors } = theme;
  const sendButton = selected && <Pressable accessibilityRole="button"
    accessibilityLabel={`仅发送文字给 ${selected.name}`} accessibilityState={{ busy: !!busy, disabled: !!busy || empty }}
    disabled={!!busy || empty} onPress={() => void start(selected.id, selected.name, true)}
    style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", flexShrink: 1, minWidth: 0,
      gap: space.xs, paddingHorizontal: space.sm, minHeight: layout.compact ? 44 : 28, borderRadius: radius.medium,
      backgroundColor: empty ? colors.surface2 : colors.accent, opacity: pressed || busy || empty ? 0.55 : 1 })}>
    <Icon name="Send" size={14} color={empty ? colors.foreground : colors.accentForeground} />
    <Text numberOfLines={1} style={{ color: empty ? colors.foreground : colors.accentForeground, fontSize: font.small, flexShrink: 1 }}>
      {busy ? "发送中…" : `仅发文字给 ${selected.name}`}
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
    return <View style={{ flexDirection: "row", alignItems: "center", maxWidth: 310 }}>
      {sendButton}
      <Pressable accessibilityRole="button" accessibilityLabel="取消选择 Bot" disabled={!!busy}
        hitSlop={{ top: 6, bottom: 6 }} style={{ width: 32, height: 28, alignItems: "center", justifyContent: "center" }} onPress={() => setRecipient(null)}>
        <Icon name="X" size={14} color={colors.foregroundMuted} />
      </Pressable>
      <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: font.small }}>回车新建普通会话</Text>
    </View>;
  }

  const results = matches(needle);
  const isLong = (text: string) => text.length > 36 || /[\r\n]/.test(text);
  const editDraft = (text: string) => {
    if (!isLong(text)) setExpanded(false);
    setLocalDraft(text);
  };
  const field = (message: boolean) => {
    const value = message ? localDraft : query;
    const update = message ? editDraft : setQuery;
    return <View style={{ justifyContent: "center" }}>
      <TextInput multiline={message} editable={!busy} value={value} onChangeText={update}
        autoCapitalize={message ? "sentences" : "none"} autoCorrect={message ? undefined : false}
        accessibilityLabel={message ? "Bot 消息" : "搜索 Bot 名称或角色"}
        placeholder={message ? "输入消息" : "搜索名称或角色"}
        placeholderTextColor={colors.foregroundMuted}
        style={{ ...fieldStyle(theme), paddingLeft: message ? space.md : 36, paddingRight: 64,
          ...(message ? { height: expanded && isLong(value) ? 124 : 72, textAlignVertical: "top" } : {}) }} />
      {!message && <View pointerEvents="none" style={{ position: "absolute", left: space.md }}>
        <Icon name="Search" size={16} color={colors.foregroundMuted} />
      </View>}
      {!!value && <View style={{ position: "absolute", right: space.lg }}>
        <Button theme={theme} icon="X" label="" variant="ghost" disabled={!!busy}
          accessibilityLabel={message ? "清空 Bot 消息" : "清空搜索"} onPress={() => update("")} />
      </View>}
    </View>;
  };
  return <View style={{ backgroundColor: colors.surface1, borderRadius: radius.large }}>
    <View style={{ flexDirection: "row" }}>
      {(["open", "send"] as const).map(action => {
        const label = action === "open" ? "Bot 会话" : "写给 Bot";
        const active = visible && mode === action;
        return <Pressable key={action} accessibilityRole="button" accessibilityLabel={label}
          accessibilityState={{ disabled: !!busy, expanded: active }} disabled={!!busy}
          onPress={() => { setQuery(""); setExpanded(false); setMode(action); setVisible(!active); setRecipient(null); }}
          style={({ pressed }) => ({ flex: 1, minHeight: 56, borderRadius: radius.large,
            backgroundColor: active ? colors.surface2 : "transparent", flexDirection: "row", gap: space.sm,
            justifyContent: "center", alignItems: "center", opacity: pressed || busy ? 0.6 : 1 })}>
          {active && <View pointerEvents="none" style={{ position: "absolute", bottom: 0, height: 3, left: "20%", right: "20%", backgroundColor: colors.accent }} />}
          <Icon name={action === "open" ? "Bot" : "Send"} color={colors.foreground} size={16} />
          <Text style={{ color: colors.foreground, fontSize: font.body }}>{label}</Text>
          <Icon name={active ? "ChevronUp" : "ChevronDown"} color={colors.foregroundMuted} size={12} />
        </Pressable>;
      })}
      <View pointerEvents="none" style={{ position: "absolute", left: "50%", top: 16, height: 24,
        width: 1, backgroundColor: colors.foregroundMuted, opacity: 0.45 }} />
    </View>
    {visible && <View style={{ padding: space.sm, gap: space.sm }}>
      {selected ? <>
        <Text style={{ color: colors.foregroundMuted, fontSize: font.small }}>此处单独发送文字，不带入工作区草稿。</Text>
        {field(true)}
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Button theme={theme} label="重选" variant="ghost" disabled={!!busy} onPress={() => setRecipient(null)} />
          {isLong(localDraft) && <Button theme={theme} label={expanded ? "收起" : "展开"} variant="ghost"
            expanded={expanded} disabled={!!busy} onPress={() => setExpanded(current => !current)} />}
          {sendButton}
        </View>
      </> : <>
        {field(false)}
        <ScrollView style={{ maxHeight: 192 }} keyboardShouldPersistTaps="handled">
          {!results.length && <Text style={{ color: colors.foregroundMuted, padding: space.sm }}>未找到匹配的 Bot</Text>}
          {results.map(bot => <Pressable key={bot.id} accessibilityRole="button" disabled={!!busy}
            accessibilityLabel={`${sending ? "选择" : "打开"} ${bot.name}`}
            onPress={() => sending ? setRecipient(bot.id) : void start(bot.id, bot.name)}
            style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", minHeight: 48,
              gap: space.sm, paddingHorizontal: space.sm, opacity: pressed ? 0.6 : 1 })}>
            <BotAvatar bot={bot} size={28} />
            <Text numberOfLines={1} style={{ color: colors.foreground, flexShrink: 1 }}>{bot.name}</Text>
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, flexShrink: 1, fontSize: font.small }}>{bot.roleTitle}</Text>
            <Text style={{ marginLeft: "auto", color: colors.foregroundMuted, fontSize: font.small }}>{sending ? "选择" : "打开"}</Text>
          </Pressable>)}
        </ScrollView>
      </>}
    </View>}
  </View>;
}
