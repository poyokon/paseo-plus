import { useComposer, useNewWorkspace, type PluginHostProps } from "@getpaseo/plugin/client";
import { Combobox, Modal, Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { getOpenBotThreads } from "../../shared/bots";
import { Button, row } from "../ui/primitives";
import { fieldStyle, font, radius, space } from "../ui/tokens";
import { BotAvatar } from "./identity";
import { launchBot, newChatRequestId, type BotLauncher, type TopicDraft, type TopicRuntime } from "./launch";
import { formatBotRpcError, sortBots } from "./model";
import { useBots } from "./store";
import { TopicPicker } from "./topic-picker";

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
  const toast = useToast();
  const [visible, setVisible] = useState(false);
  const [choice, setChoice] = useState<{ draft: TopicDraft; text: string; runtime: TopicRuntime }>();
  const [busy, setBusy] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [recipient, setRecipient] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [localDraft, setLocalDraft] = useState("");
  const [mode, setMode] = useState<"new" | "send">("new");
  const sending = !!composer || (layout.compact && mode === "send");
  const prompt = composer?.prompt ?? localDraft;
  const locked = useRef(false);
  const pending = useRef<{ agentId: string; id: string; text: string; requestId: string } | undefined>(undefined);
  const live = useRef<{ prompt?: string; hostId: string | null } | null>(null);
  useLayoutEffect(() => {
    live.current = { prompt, hostId: store.error || store.layoutPreview ? null : store.hostId };
    return () => { live.current = null; };
  }, [prompt, store.hostId, store.error, store.layoutPreview]);

  if (store.error || store.layoutPreview || store.hostId !== host.id || (composer && !store.bots.length)) return null;
  const needle = query.trim().toLowerCase();
  const bots = sortBots(store.bots);
  const selected = bots.find(bot => bot.id === recipient);
  const matches = (search: string) => bots.filter(bot =>
    [bot.name, bot.roleTitle].some(text => text.toLowerCase().includes(search)));
  const empty = sending && !prompt.trim();

  const clearSource = () => composer ? composer.setPrompt("") : setLocalDraft("");

  function createBot() {
    if (locked.current || live.current?.hostId !== host.id) return;
    launcher.openScreen({ screenId: "bots", params: { action: "create" } });
    setVisible(false);
  }

  function startTopic(id: string) {
    if (locked.current || live.current?.hostId !== host.id) return;
    const bot = bots.find(entry => entry.id === id);
    if (!bot) return;
    locked.current = true;
    try {
      launcher.openDraft(host.id, id, bot.runtime, "", true);
      setVisible(false);
    } catch (error) {
      toast.show(formatBotRpcError(error, "无法新建 Bot 话题"), { variant: "error" });
    } finally {
      queueMicrotask(() => { locked.current = false; });
    }
  }

  async function sendToBot(id: string, name: string) {
    if (locked.current || empty) return;
    const bot = bots.find(entry => entry.id === id);
    if (!bot) return;
    const existingDraft = () => launcher.getActive(host.id, id) ??
      launcher.recoveries(host.id).find(item => item.botId === id && !item.completed);
    const draftTopic = () => {
      const draft = existingDraft();
      if (draft) {
        setChoice({ draft, text: prompt, runtime: bot.runtime });
        return;
      }
      launcher.openDraft(host.id, id, bot.runtime, prompt);
      if (live.current?.prompt === prompt) clearSource();
    };
    const target = bot.activeAgentId ?? getOpenBotThreads(bot).at(-1)?.agentId;
    const opensDraft = !target;
    locked.current = true;
    setBusy(id);
    let sent = false;
    try {
      if (opensDraft || existingDraft()) {
        setVisible(false);
        draftTopic();
        return;
      }
      await launchBot({
        id, hostId: host.id, botHostId: store.hostId, draftTopic,
        async ensure() {
          const result = await store.chat({ id, hostId: host.id, agentId: target });
          if (result.agentId !== target || result.status !== "ready") throw new Error("话题归属发生变化");
          return { agentId: target };
        },
        current: () => live.current?.hostId === host.id,
        message: {
          text: prompt,
          draft: () => live.current?.prompt ?? "",
          clear: clearSource,
          async send(agentId, text) {
            const previous = pending.current;
            const checkOnly = previous?.id === id && previous.agentId === agentId && previous.text === text;
            const requestId = checkOnly ? previous.requestId : newChatRequestId();
            pending.current = { agentId, id, text, requestId };
            const result = await store.chat({ id, hostId: host.id, agentId, submission: { requestId, text, checkOnly } });
            if (result.agentId !== agentId) throw new Error("会话回执不匹配");
            if (result.status === "unstarted") {
              if (!checkOnly) pending.current = undefined;
              throw new Error(result.error);
            }
            if (result.status !== "sent") throw new Error("回执未确认，原文已保留，请先核对会话和队列。");
            pending.current = undefined;
            sent = true;
          },
        },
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
    disabled={!!busy || empty} onPress={() => void sendToBot(selected.id, selected.name)}
    style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", flexShrink: 1, minWidth: 0,
      gap: space.xs, paddingHorizontal: space.sm, minHeight: layout.compact ? 44 : 28, borderRadius: radius.medium,
      backgroundColor: empty ? colors.surface2 : colors.accent, opacity: pressed || busy || empty ? 0.55 : 1 })}>
    <Icon name="Send" size={14} color={empty ? colors.foreground : colors.accentForeground} />
    <Text numberOfLines={1} style={{ color: empty ? colors.foreground : colors.accentForeground, fontSize: font.small, flexShrink: 1 }}>
      {busy ? "发送中…" : `仅发文字给 ${selected.name}`}
    </Text>
  </Pressable>;

  if (!layout.compact) {
    const picker = <Combobox title={composer ? "发给 Bot" : "Bot"} icon={composer ? "Send" : "MessageSquarePlus"}
      value={null} disabled={!!busy}
      search={async ({ query }) => {
        const items = matches(query.trim().toLowerCase()).map(bot => ({
          id: bot.id, label: bot.name,
          description: composer ? bot.roleTitle || undefined : ["新话题", bot.roleTitle].filter(Boolean).join(" · "),
        }));
        if (!composer && !query.trim()) items.push({ id: "bot:create", label: "＋ 创建新 Bot", description: undefined });
        return items;
      }}
      onSelect={({ item }) => {
        if (locked.current) return;
        if (!composer) return item.id === "bot:create" ? createBot() : startTopic(item.id);
        setRecipient(item.id);
      }} />;
    if (!composer) return <TopicPicker theme={theme} matches={matches} onSelect={startTopic} onCreate={createBot} fallback={picker} />;
    if (!selected) return picker;
    return <View style={{ flexDirection: "row", alignItems: "center", maxWidth: 310 }}>
      {sendButton}
      <Pressable accessibilityRole="button" accessibilityLabel="取消选择 Bot" disabled={!!busy}
        hitSlop={{ top: 6, bottom: 6 }} style={{ width: 32, height: 28, alignItems: "center", justifyContent: "center" }} onPress={() => setRecipient(null)}>
        <Icon name="X" size={14} color={colors.foregroundMuted} />
      </Pressable>
      <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: font.small }}>回车新建普通会话</Text>
    </View>;
  }

  if (!bots.length) return <Button theme={theme} icon="Plus" label="创建新 Bot" onPress={createBot} />;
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
      {(["new", "send"] as const).map(action => {
        const label = action === "new" ? "新话题" : "写给 Bot";
        const active = visible && mode === action;
        return <Pressable key={action} accessibilityRole="button" accessibilityLabel={label}
          accessibilityState={{ disabled: !!busy, expanded: active }} disabled={!!busy}
          onPress={() => { setQuery(""); setExpanded(false); setMode(action); setVisible(!active); setRecipient(null); }}
          style={({ pressed }) => ({ flex: 1, minHeight: 56, borderRadius: radius.large,
            backgroundColor: active ? colors.surface2 : "transparent", flexDirection: "row", gap: space.sm,
            justifyContent: "center", alignItems: "center", opacity: pressed || busy ? 0.6 : 1 })}>
          {active && <View pointerEvents="none" style={{ position: "absolute", bottom: 0, height: 3, left: "20%", right: "20%", backgroundColor: colors.accent }} />}
          <Icon name={action === "new" ? "MessageSquarePlus" : "Send"} color={colors.foreground} size={16} />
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
            accessibilityLabel={sending ? `选择 ${bot.name}` : `为 ${bot.name} 新建话题`}
            onPress={() => sending ? setRecipient(bot.id) : startTopic(bot.id)}
            style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", minHeight: 48,
              gap: space.sm, paddingHorizontal: space.sm, opacity: pressed ? 0.6 : 1 })}>
            <BotAvatar bot={bot} size={28} />
            <Text numberOfLines={1} style={{ color: colors.foreground, flexShrink: 1 }}>{bot.name}</Text>
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, flexShrink: 1, fontSize: font.small }}>{bot.roleTitle}</Text>
            <Text style={{ marginLeft: "auto", color: colors.foregroundMuted, fontSize: font.small }}>{sending ? "选择" : "新建"}</Text>
          </Pressable>)}
        </ScrollView>
        {!sending && <Button theme={theme} icon="Plus" label="创建新 Bot" variant="ghost" onPress={createBot} />}
      </>}
    </View>}
  </View>;
}
