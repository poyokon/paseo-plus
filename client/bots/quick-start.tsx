import { useComposer, useHosts, useNewWorkspace, useSettings, type PluginHostProps } from "@getpaseo/plugin/client";
import { Combobox, Modal, Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import { botsSettings, getOpenBotThreads } from "../../shared/bots";
import { Button, row } from "../ui/primitives";
import { fieldStyle, font, radius, space } from "../ui/tokens";
import { BotAvatar } from "./identity";
import { launchBot, newChatRequestId, type BotLauncher, type QuickReceipt, type TopicDraft, type TopicRuntime } from "./launch";
import { formatBotRpcError, sortBots } from "./model";
import { useBots } from "./store";
import { TopicPicker } from "./topic-picker";

type Props = PluginHostProps & { launcher: BotLauncher };

export function BotShortcuts(props: Props) {
  const workspace = useNewWorkspace();
  const settings = useSettings(botsSettings);
  useLayoutEffect(() => props.launcher.mountWorkspace(workspace.host.id), [props.launcher, workspace.host.id]);
  if (settings.status === "ready" && settings.values.hideSidebarEntry) return null;
  if (workspace.host.id !== props.host.id) return null;
  return <BotActions key={props.host.id} {...props} />;
}

export function BotComposer(props: Props) {
  const composer = useComposer();
  const settings = useSettings(botsSettings);
  if (settings.status === "ready" && settings.values.hideSidebarEntry) return null;
  if (props.layout.compact || composer.context !== "new-workspace") return null;
  return <WorkspaceComposer {...props} composer={composer} />;
}

function WorkspaceComposer(props: Props & { composer: ReturnType<typeof useComposer> }) {
  const hosts = useHosts();
  const selected = useSyncExternalStore(props.launcher.subscribe, props.launcher.workspaceHost);
  if ((selected ?? (hosts.length === 1 ? hosts[0].serverId : undefined)) !== props.host.id) return null;
  return <BotActions key={props.host.id} {...props} />;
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
  useSyncExternalStore(launcher.subscribe, launcher.snapshot);
  const bots = sortBots(store.bots);
  const selected = bots.find(bot => bot.id === recipient);
  const target = selected?.activeAgentId ?? (selected && getOpenBotThreads(selected).at(-1)?.agentId);
  const pending = selected && launcher.quickReceipt(host.id, selected.id);
  const live = useRef<{ prompt: string; hostId: string; recipient?: string; target?: string; source: symbol } | null>(null);
  const available = !store.error && store.hostId === host.id;
  useLayoutEffect(() => {
    live.current = available ? { prompt, hostId: host.id, recipient: selected?.id, target, source: Symbol() } : null;
    return () => { live.current = null; };
  }, [prompt, available, host.id, selected?.id, target]);

  if (!available || (composer && !store.bots.length)) return null;
  const needle = query.trim().toLowerCase();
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

  async function checkReceipt(receipt: QuickReceipt) {
    if (locked.current || receipt.busy || live.current?.recipient !== receipt.botId ||
        launcher.quickReceipt(host.id, receipt.botId) !== receipt) return;
    locked.current = true;
    setBusy(receipt.botId);
    launcher.setQuickReceipt(receipt, "busy");
    const { botId: id, hostId, agentId, requestId, text } = receipt;
    try {
      const result = await store.chat({ id, hostId, agentId, submission: { text, requestId, checkOnly: true } });
      if (result.agentId !== agentId || result.status !== "sent") throw new Error("尚未确认送达，请核对原会话与队列。");
      if (!launcher.setQuickReceipt(receipt, "clear")) return;
      if (live.current?.source === receipt.source && live.current.prompt === text) clearSource();
      if (live.current?.hostId === hostId) toast.show("已确认原消息送达", { variant: "success" });
    } catch (error) {
      launcher.setQuickReceipt(receipt, "uncertain");
      if (live.current?.hostId === hostId) toast.show(formatBotRpcError(error), { variant: "warning" });
    } finally {
      locked.current = false;
      setBusy(null);
    }
  }

  async function sendToBot(id: string, name: string) {
    const origin = live.current;
    if (locked.current || empty || launcher.quickReceipt(host.id, id) || !origin ||
        origin.hostId !== host.id || origin.recipient !== id || origin.prompt !== prompt || origin.target !== target) return;
    const bot = bots.find(entry => entry.id === id);
    if (!bot) return;
    const existingDraft = () => launcher.getActive(host.id, id) ??
      launcher.recoveries(host.id).find(item => item.botId === id);
    let expired = false;
    const draftTopic = () => {
      const draft = existingDraft();
      if (draft) {
        setChoice({ draft, text: prompt, runtime: bot.runtime });
        return;
      }
      launcher.openDraft(host.id, id, bot.runtime, prompt);
      if (expired) toast.show("原话题已结束，已将文字复制到新草稿，请确认后发送。", { variant: "warning" });
      else if (live.current === origin) clearSource();
    };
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
          if (live.current && live.current.prompt !== origin.prompt) throw new Error("草稿已修改，请重新确认发送。");
          if (result.agentId === target && result.status === "ended") {
            expired = true;
            return null;
          }
          if (result.agentId !== target || result.status !== "ready") throw new Error("话题归属发生变化");
          return { agentId: target };
        },
        current: () => live.current === origin,
        message: {
          text: prompt,
          draft: () => live.current?.prompt ?? "",
          clear: clearSource,
          async send(agentId, text) {
            const requestId = newChatRequestId();
            const receipt = { hostId: host.id, botId: id, agentId, text, requestId, source: origin.source, busy: true };
            if (!launcher.setQuickReceipt(receipt, "busy")) throw new Error("请先核对上一条消息");
            let resolved = false;
            try {
              const result = await store.chat({ id, hostId: host.id, agentId, submission: { requestId, text } });
              if (result.agentId !== agentId) throw new Error("会话回执不匹配");
              if (result.status === "uncertain" || result.status === "ready") {
                throw new Error("回执未确认，原文已保留，请先核对会话和队列。");
              }
              resolved = true;
              if (result.status === "unstarted") throw new Error(result.error);
              if (result.status === "ended") {
                expired = true;
                throw new Error("原话题已结束，消息未发送");
              }
              sent = true;
            } finally {
              launcher.setQuickReceipt(receipt, resolved ? "clear" : "uncertain");
            }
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
      } else if (expired && live.current === origin) {
        draftTopic();
      } else if (live.current?.hostId === host.id) {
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
  const sendButton = pending ? <View style={{ flexShrink: 1, gap: space.xs }}>
    <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: font.small }}>
      {pending.busy ? "正在处理" : "待核对"} · {selected?.name} · {pending.agentId !== target ? "原话题 · " : ""}{pending.text}
    </Text>
    <View style={{ ...row, flexWrap: "wrap" }}>
      <Button theme={theme} size="sm" label="核对发送回执" disabled={pending.busy || !!busy}
        onPress={() => void checkReceipt(pending)} />
      <Button theme={theme} size="sm" variant="ghost" label="确认未送达，允许重发" disabled={pending.busy || !!busy}
        onPress={() => {
          if (!locked.current && !pending.busy && live.current?.recipient === pending.botId &&
              launcher.quickReceipt(host.id, pending.botId) === pending) launcher.setQuickReceipt(pending, "clear");
        }} />
    </View>
  </View> : selected && <Pressable accessibilityRole="button"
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
      {!pending && <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: font.small }}>回车新建普通会话</Text>}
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
