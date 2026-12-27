import type { PluginTheme } from "@getpaseo/plugin";
import { useSettings } from "@getpaseo/plugin/client";
import * as HostUI from "@getpaseo/plugin/client/ui";
import { Markdown, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useMemo, useRef, useState, type ComponentType } from "react";
import { Text, View } from "react-native";
import { parseFactoryCard } from "../../shared/factory-card";
import { parseChoicesBlock, type NormalizedChoicesSpec } from "../../shared/quick-choices";
import { parseRichReplyBlock, segmentRichReplyMessage } from "../../shared/rich-reply";
import { ConversationCard } from "../factory/conversation-card";
import { buildFormSubmission, canSubmitQuickChoices, createQuickChoicesState, setChoiceOtherText, toggleChoiceOption } from "../quick-choices/model";
import { RichReplyCardContent } from "../rich-reply/card";
import { Button, row } from "../ui/primitives";
import { ChatTranscript, type ChatTranscriptMessage, type ChatTranscriptProps } from "./chat-transcript";
import { botChatDisplaySettings } from "../../shared/bots";
import { displayMessages, type ChatDisplay } from "./chat-display";
import { Option, Options } from "./Options";
import { FindBar } from "./FindBar";
import { canFork } from "./chat-stream";
import { quoteMessage } from "./logic";

const NativeChat = (HostUI as typeof HostUI & {
  AgentChat?: ComponentType<{ agentId: string; hostId: string; composer: false }>;
}).AgentChat;
const modes: { value: ChatDisplay; label: string; description: string }[] = [
  { value: "full", label: "完整", description: "逐条显示工具调用和回复" },
  { value: "collapseToolCalls", label: "折叠工具调用", description: "合并连续的工具调用" },
  { value: "collapseTurns", label: "折叠轮次", description: "折叠已完成轮次的中间过程" },
];
if (typeof NativeChat === "function") modes.push({ value: "native", label: "跟随 Paseo", description: "使用原生会话视图及其显示设置" });

function Choices({ spec, theme, insert, enabled }: { enabled: boolean; spec: NormalizedChoicesSpec; theme: PluginTheme; insert(text: string): void }) {
  const [state, update] = useState(createQuickChoicesState);
  const result = buildFormSubmission(spec, state);
  return <View style={{ gap: 12, paddingVertical: 8 }}>
    {!!spec.title && <Text style={{ color: theme.colors.foreground }}>{spec.title}</Text>}
    {spec.questions.map(question => <View key={question.id} style={{ gap: 8 }}>
      {!!question.title && <Text style={{ color: theme.colors.foreground }}>{question.title}</Text>}
      {question.options.map(option => <Option card key={option.key} theme={theme}
        label={option.key + " · " + option.label}
        hint={[option.recommended ? "推荐" : "", option.description].filter(Boolean).join(" · ")} selected={state.answers[question.id]?.selectedKeys.includes(option.key)}
        onPress={() => update(value => toggleChoiceOption(spec, value, question.id, option.key))} />)}
      {question.allowOther && <TextInput placeholder="补充说明" accessibilityLabel={(question.title ?? "") + "补充说明"}
        placeholderTextColor={theme.colors.foregroundMuted}
        style={{ color: theme.colors.foreground, backgroundColor: theme.colors.surface1, borderColor: theme.colors.border,
          borderWidth: 1, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 10, minHeight: 64,
          fontSize: 14, lineHeight: 20, textAlignVertical: "top" }}
        value={state.answers[question.id]?.otherText ?? ""} multiline
        onChangeText={text => update(value => setChoiceOtherText(spec, value, question.id, text))} />}
    </View>)}
    <Button theme={theme} size="sm" label="填入回复" disabled={!enabled || !result.ok || !canSubmitQuickChoices(spec, state)} onPress={() => { if (result.ok) insert(result.reply); }} />
  </View>;
}

export function useChatDisplay(theme: PluginTheme) {
  const settings = useSettings(botChatDisplaySettings);
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const saving = useRef(false);
  const preference = settings.status === "ready" ? settings.values.mode : undefined;
  const mode = modes.find(item => item.value === preference)?.value ?? "collapseToolCalls";
  async function changeMode({ value }: { value: ChatDisplay }) {
    if (settings.status !== "ready" || settings.saving || saving.current || mode === value) return;
    saving.current = true;
    try {
      if (!await settings.save({ mode: value }, settings.revision)) {
        toast.error("聊天显示设置保存失败，请重试");
        await settings.reload();
      }
    } finally { saving.current = false; }
  }
  async function recover() {
    if (saving.current) return;
    saving.current = true;
    try {
      if (settings.status === "invalid") {
        if (!await settings.reset()) toast.error("重置聊天显示设置失败，请重试");
      } else await settings.reload();
    } finally { saving.current = false; }
  }
  const control = settings.status === "invalid" || settings.status === "error"
    ? <Button theme={theme} label={settings.status === "invalid" ? "重置显示设置" : "重试显示设置"} size="sm" onPress={() => void recover()} />
    : <>
      <Button theme={theme} icon="Rows3" label="" accessibilityLabel="聊天显示" size="sm" variant="ghost"
        expanded={open} disabled={settings.status !== "ready" || settings.saving} onPress={() => setOpen(true)} />
      {open && <Options theme={theme} title="聊天显示" close={() => setOpen(false)}>
          {modes.map(item => <Option key={item.value} theme={theme} label={item.label} accessibilityLabel={item.label}
            hint={item.description} selected={mode === item.value} onPress={() => { setOpen(false); void changeMode(item); }} />)}
        </Options>}
    </>;
  return { control, mode };
}

export const ChatStream = memo(function ChatStream({ mode, hostId, active, connected, agentId, workspaceId, scope, bookmarks, canInsert, insert, fork, forking, onError, ...props }: ChatTranscriptProps & {
  mode: ChatDisplay; hostId: string; active: boolean; connected: boolean; agentId: string; workspaceId: string; scope: string; bookmarks: Set<string>; canInsert: boolean;
  insert(text: string): void; onError(message: string): void;
  fork(message: ChatTranscriptMessage): void; forking: boolean;
}) {
  const { theme, messages } = props;
  const { colors } = theme;
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [selectFork, setSelectFork] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [saved, setSaved] = useState(false);
  const [version, refresh] = useState(0);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<string | null>(null);
  const needle = findOpen ? query.trim().toLowerCase() : "";
  const key = (id: string) => JSON.stringify([scope, id]);
  const matches = useMemo(() => !saved && !needle ? messages : messages.filter(item => (!saved || bookmarks.has(key(item.id))) &&
    (!needle || item.text.toLowerCase().includes(needle))), [messages, saved, version, needle, scope, bookmarks]);
  const filtered = !!needle || saved;
  const projected = useMemo(() => displayMessages(messages, mode, active, expanded, id => {
    setExpanded(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }), [messages, mode, active, expanded]);
  const groups = useMemo(() => projected.filter(item => item.group), [projected]);
  const allOpen = groups.every(item => item.group?.expanded);
  const canEmbed = mode === "native" && connected && !!workspaceId && typeof NativeChat === "function";
  const native = canEmbed && !filtered && !selectFork;
  const failures = useMemo(() => native ? messages.filter(item => item.tool?.status === "failed").length : 0, [messages, native]);
  const index = found ? matches.findIndex(item => item.id === found) : -1;
  const position = index < 0 ? matches.length - 1 : index;
  const visible = !filtered ? projected : needle && position >= 0 ? [matches[position]] : matches;
  const findOlder = () => {
    if (position > 0) setFound(matches[position - 1].id);
    else if (props.onLoadOlder && !props.loadingOlder) props.onLoadOlder();
  };
  const findNewer = () => {
    if (position >= 0 && position < matches.length - 1) setFound(matches[position + 1].id);
  };
  const actions = useCallback((message: ChatTranscriptMessage) => {
    if (message.pending || (!message.text.trim() && !message.imageCount)) return null;
    const id = key(message.id);
    const bookmarked = bookmarks.has(id);
    return <View style={{ ...row, gap: 2 }}>
      {connected && canFork(message) && <Button theme={theme} size="sm" label="" icon="GitBranch"
        variant="ghost" accessibilityLabel="从此处分叉话题" disabled={forking}
        onPress={() => fork(message)} />}
      {!!message.text.trim() && <Button theme={theme} size="sm" label="" icon="Quote" variant="ghost" accessibilityLabel="引用消息" disabled={!canInsert}
        onPress={() => {
          try { insert(quoteMessage(message.text, message.role === "user" ? "user" : "assistant")); }
          catch (error) { onError(String(error)); }
        }} />}
      <Button theme={theme} size="sm" label="" icon="Bookmark" selected={bookmarked} variant="ghost"
        accessibilityLabel={bookmarked ? "取消收藏消息" : "收藏消息"} onPress={() => {
          if (bookmarked) bookmarks.delete(id);
          else if (bookmarks.size < 500) bookmarks.add(id);
          else return onError("已收藏 500 条消息，请先移除部分收藏。");
          refresh(n => n + 1);
        }} />
    </View>;
  }, [scope, bookmarks, version, connected, theme, forking, fork, canInsert, insert, onError]);
  const renderAssistant = useCallback((message: ChatTranscriptMessage, compact: boolean) => {
    if (message.pending || !connected) return null;
    const card = parseFactoryCard(message.text);
    if (card && workspaceId) return <>
      {!!card.before && <Markdown>{card.before}</Markdown>}
      <ConversationCard agentId={agentId} workspaceId={workspaceId} runId={card.runId} theme={theme} />
      {!!card.after && <Markdown>{card.after}</Markdown>}
    </>;
    const segments = segmentRichReplyMessage(message.text, "complete");
    if (!segments.some(segment => segment.kind !== "text")) return null;
    return segments.map((segment, i) => {
      const id = JSON.stringify([scope, message.id, i]);
      if (segment.kind === "text") return <Markdown key={id}>{segment.text}</Markdown>;
      if (segment.complete && segment.kind === "reply") {
        const parsed = parseRichReplyBlock(segment.code);
        if (parsed.ok) return <RichReplyCardContent key={id} theme={theme} streaming={false} compact={compact}
          stateKey={id} code={segment.code} spec={parsed.spec} />;
      }
      if (segment.complete && segment.kind === "choices") {
        const parsed = parseChoicesBlock(segment.code);
        if (parsed.ok) return <Choices enabled={canInsert} key={id} theme={theme} spec={parsed.spec} insert={insert} />;
      }
      return <Text key={id} selectable style={{ color: colors.foreground }}>{segment.code}</Text>;
    });
  }, [connected, workspaceId, agentId, theme, scope, canInsert, insert]);
  return <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
    <View style={{ ...row, justifyContent: "flex-end", paddingHorizontal: 12 }}>
      {forking && <Text style={{ color: colors.foregroundMuted }}>正在读取历史…</Text>}
      {canEmbed && <Button theme={theme} label={selectFork ? "返回原生视图" : "选择分叉点"} icon="GitBranch"
        size="sm" variant="ghost" onPress={() => setSelectFork(value => !value)} />}
      {!filtered && groups.length > 0 && <Button theme={theme} label="" icon={allOpen ? "ChevronsDownUp" : "ChevronsUpDown"}
        accessibilityLabel={allOpen ? "全部折叠" : "全部展开"} size="sm" variant="ghost"
        onPress={() => setExpanded(new Set(allOpen ? [] : groups.map(item => item.id)))} />}
      <Button theme={theme} label="" icon="Search" accessibilityLabel="查找消息" size="sm" variant="ghost"
        selected={findOpen} onPress={() => setFindOpen(value => !value)} />
      <Button theme={theme} label={saved ? "本次收藏" : ""} icon="Bookmark" accessibilityLabel="本次收藏" size="sm"
        variant="ghost" selected={saved} onPress={() => setSaved(value => !value)} />
    </View>
    {findOpen && <FindBar colors={colors} query={query} position={position + 1} total={matches.length}
      busy={!!props.loadingOlder} onQuery={value => { setQuery(value); setFound(null); }}
      onOlder={findOlder} onNewer={findNewer} onClose={() => setFindOpen(false)} />}
    {failures > 0 && <Text style={{ paddingHorizontal: 16, color: colors.statusDanger }}>
      已加载的记录中有 {failures} 次工具调用失败
    </Text>}
    {native && NativeChat ? <View style={{ flex: 1, minHeight: 0 }}>
      <NativeChat hostId={hostId} agentId={agentId} composer={false} />
      {messages.filter(item => item.delivery).map(item => <Text key={item.id} numberOfLines={2}
        style={{ color: colors.foregroundMuted, paddingHorizontal: 12, alignSelf: "flex-end" }}>
        {item.delivery} · {item.text || item.imageCount + " 张图片"}
      </Text>)}
    </View> : <ChatTranscript {...props} foldState={expanded} messages={visible}
      actions={actions} renderAssistant={renderAssistant}
      empty={needle || saved ? <Text style={{ padding: 16, color: colors.foregroundMuted }}>已加载的消息中没有匹配项</Text> : props.empty} />}
    {(saved || !!needle) && !matches.length && props.onLoadOlder && <Button theme={theme} label="查找更早的消息"
      disabled={props.loadingOlder} onPress={props.onLoadOlder} />}
  </View>;
});
