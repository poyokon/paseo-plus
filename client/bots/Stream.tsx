import type { PluginTheme } from "@getpaseo/plugin";
import { Markdown, TextInput } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Text, View } from "react-native";
import { parseFactoryCard } from "../../shared/factory-card";
import { parseChoicesBlock, type NormalizedChoicesSpec } from "../../shared/quick-choices";
import { parseRichReplyBlock, segmentRichReplyMessage } from "../../shared/rich-reply";
import { ConversationCard } from "../factory/conversation-card";
import { buildFormSubmission, canSubmitQuickChoices, createQuickChoicesState, setChoiceOtherText, toggleChoiceOption } from "../quick-choices/model";
import { RichReplyCardContent } from "../rich-reply/card";
import { Button, row } from "../ui/primitives";
import { ChatTranscript, type ChatTranscriptMessage, type ChatTranscriptProps } from "./chat-transcript";
import { FindBar } from "./FindBar";
import { quoteMessage } from "./logic";

function Choices({ spec, theme, insert, enabled }: { enabled: boolean; spec: NormalizedChoicesSpec; theme: PluginTheme; insert(text: string): void }) {
  const [state, update] = useState(createQuickChoicesState);
  const result = buildFormSubmission(spec, state);
  return <View style={{ gap: 8 }}>
    {!!spec.title && <Text style={{ color: theme.colors.foreground }}>{spec.title}</Text>}
    {spec.questions.map(question => <View key={question.id} style={{ gap: 4 }}>
      {!!question.title && <Text style={{ color: theme.colors.foreground }}>{question.title}</Text>}
      {question.options.map(option => <Button key={option.key} theme={theme}
        label={option.key + " · " + option.label}
        hint={[option.recommended ? "推荐" : "", option.description].filter(Boolean).join(" · ")} selected={state.answers[question.id]?.selectedKeys.includes(option.key)}
        onPress={() => update(value => toggleChoiceOption(spec, value, question.id, option.key))} />)}
      {question.allowOther && <TextInput placeholder="补充说明" accessibilityLabel={(question.title ?? "") + "补充说明"}
        value={state.answers[question.id]?.otherText ?? ""} multiline
        onChangeText={text => update(value => setChoiceOtherText(spec, value, question.id, text))} />}
    </View>)}
    <Button theme={theme} size="sm" label="填入回复" disabled={!enabled || !result.ok || !canSubmitQuickChoices(spec, state)} onPress={() => { if (result.ok) insert(result.reply); }} />
  </View>;
}

export function ChatStream({ agentId, workspaceId, scope, bookmarks, canInsert, insert, onError, ...props }: ChatTranscriptProps & {
  agentId: string; workspaceId: string; scope: string; bookmarks: Set<string>; canInsert: boolean;
  insert(text: string): void; onError(message: string): void;
}) {
  const { theme, messages } = props;
  const { colors } = theme;
  const [findOpen, setFindOpen] = useState(false);
  const [saved, setSaved] = useState(false);
  const [version, refresh] = useState(0);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<string | null>(null);
  const needle = findOpen ? query.trim().toLowerCase() : "";
  const key = (id: string) => JSON.stringify([scope, id]);
  const matches = useMemo(() => messages.filter(item => (!saved || bookmarks.has(key(item.id))) &&
    (!needle || item.text.toLowerCase().includes(needle))), [messages, saved, version, needle, scope, bookmarks]);
  const index = matches.findIndex(item => item.id === found);
  const position = index < 0 ? matches.length - 1 : index;
  const findOlder = () => {
    if (position > 0) setFound(matches[position - 1].id);
    else if (props.onLoadOlder && !props.loadingOlder) props.onLoadOlder();
  };
  const findNewer = () => {
    if (position >= 0 && position < matches.length - 1) setFound(matches[position + 1].id);
  };
  function actions(message: ChatTranscriptMessage) {
    if (message.pending || !message.text.trim()) return null;
    const id = key(message.id);
    const bookmarked = bookmarks.has(id);
    return <View style={{ ...row, gap: 2 }}>
      <Button theme={theme} size="sm" label="" icon="Quote" variant="ghost" accessibilityLabel="引用消息" disabled={!canInsert}
        onPress={() => {
          try { insert(quoteMessage(message.text, message.role === "user" ? "user" : "assistant")); }
          catch (error) { onError(String(error)); }
        }} />
      <Button theme={theme} size="sm" label="" icon="Bookmark" selected={bookmarked} variant="ghost"
        accessibilityLabel={bookmarked ? "取消收藏消息" : "收藏消息"} onPress={() => {
          if (bookmarked) bookmarks.delete(id);
          else if (bookmarks.size < 500) bookmarks.add(id);
          else return onError("已收藏 500 条消息，请先移除部分收藏。");
          refresh(n => n + 1);
        }} />
    </View>;
  }
  function renderAssistant(message: ChatTranscriptMessage, compact: boolean) {
    if (message.pending) return null;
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
  }
  return <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
    <View style={{ ...row, justifyContent: "flex-end", paddingHorizontal: 12 }}>
      <Button theme={theme} label="" icon="Search" accessibilityLabel="查找消息" size="sm" variant="ghost"
        selected={findOpen} onPress={() => setFindOpen(value => !value)} />
      <Button theme={theme} label={saved ? "本次收藏" : ""} icon="Bookmark" accessibilityLabel="本次收藏" size="sm"
        variant="ghost" selected={saved} onPress={() => setSaved(value => !value)} />
    </View>
    {findOpen && <FindBar colors={colors} query={query} position={position + 1} total={matches.length}
      busy={!!props.loadingOlder} onQuery={value => { setQuery(value); setFound(null); }}
      onOlder={findOlder} onNewer={findNewer} onClose={() => setFindOpen(false)} />}
    <ChatTranscript {...props} messages={needle && position >= 0 ? [matches[position]] : matches}
      actions={actions} renderAssistant={renderAssistant}
      empty={needle || saved ? <Text style={{ padding: 16, color: colors.foregroundMuted }}>已加载的消息中没有匹配项</Text> : props.empty} />
    {(saved || !!needle) && !matches.length && props.onLoadOlder && <Button theme={theme} label="查找更早的消息"
      disabled={props.loadingOlder} onPress={props.onLoadOlder} />}
  </View>;
}
