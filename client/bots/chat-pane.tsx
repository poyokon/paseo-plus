import type { PluginTheme } from "@getpaseo/plugin";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { KeyboardAvoidingView, Platform, Text, View } from "react-native";
import type { BotRecord } from "../../shared/bots";
import { Button, Notice, StatusDot, row } from "../ui/primitives";
import { createUiTokens } from "../ui/tokens";
import { ChatTranscript } from "./chat-transcript";
import { observeChat, type ChatState } from "./chat-stream";
import { isDraftSendShortcut, newChatRequestId, type BotLauncher } from "./launch";
import { botAgentIndicator, formatBotRpcError } from "./model";
import { useBotHandle, type Bots } from "./store";

const loading: ChatState = { messages: [], loading: true };

export function ChatPane({ theme, hostId, bot, agentId, store, launcher, open, approval }: {
  theme: PluginTheme; hostId: string; bot: BotRecord; agentId: string; store: Bots; launcher: BotLauncher;
  open?: (agentId: string) => void; approval: boolean;
}) {
  const t = createUiTokens(theme);
  const handle = useBotHandle(agentId, hostId);
  const reader = useRef<ReturnType<typeof observeChat> | null>(null);
  const [state, update] = useState<ChatState>(loading);
  const [attempt, retry] = useState(0);
  const reply = launcher.reply(hostId, bot.id, agentId);
  useSyncExternalStore(reply.subscribe, reply.snapshot);
  useLayoutEffect(() => {
    update(loading);
    if (!handle) {
      update({ loading: false, messages: [], error: "无法连接会话，请重试" });
      return;
    }
    const active = observeChat(handle, store.chat, hostId, bot, agentId, update);
    reader.current = active;
    return () => {
      reader.current = null;
      active.dispose();
    };
  }, [attempt, handle, hostId, agentId, bot.id]);
  const waiting = approval || !!state.agent?.pendingPermissions?.length || state.agent?.attentionReason === "permission";
  const status = botAgentIndicator(waiting ? { attentionReason: "permission" } : state.agent);
  const connected = !!handle && !state.loading && !state.error && !!state.agent;
  const canCheck = connected && !!reply.uncertain && !reply.busy;
  const canSend = connected && !waiting && !reply.uncertain && !reply.busy && !!reply.text.trim() && reply.text.length <= 100_000;
  const revision = launcher.revision();
  async function send(checkOnly = false) {
    const active = reader.current;
    if (!(checkOnly ? canCheck : canSend) || !active?.canSend(checkOnly) || reply.busy || !!reply.uncertain !== checkOnly ||
        revision !== launcher.revision() || !reply.text.trim() || reply.text.length > 100_000) return;
    const requestId = reply.uncertain ?? newChatRequestId();
    const text = reply.text;
    reply.busy = true;
    reply.error = undefined;
    reply.publish();
    try {
      const result = await store.chat({ id: bot.id, hostId, agentId, submission: { requestId, text, checkOnly } });
      if (result.agentId === agentId && (result.status === "unstarted" || result.status === "ended") && !checkOnly) {
        reply.error = result.status === "ended" ? "话题已结束，请新建话题" : result.error;
        return;
      }
      if (result.agentId !== agentId || result.status !== "sent") throw new Error("未确认送达，请核对会话和队列。");
      if (reply.text === text) reply.text = "";
      reply.uncertain = undefined;
      active.refresh();
    } catch (cause) {
      reply.uncertain = requestId;
      reply.error = formatBotRpcError(cause);
    } finally {
      reply.busy = false;
      reply.publish();
    }
  }
  return <KeyboardAvoidingView style={{ flex: 1, minHeight: 0 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
    <View style={{ ...row, paddingHorizontal: 14, paddingVertical: 6 }}>
      <StatusDot theme={theme} tone={status.tone} />
      <Text style={{ flex: 1, color: t.statusTones[status.tone], fontSize: t.font.small }}>
        {state.loading ? "正在连接…" : state.error ? "连接中断" : status.label}
      </Text>
      {open && <Button theme={theme} variant="ghost" size="sm" icon="ExternalLink"
        label={waiting ? "前往原生会话审批" : "打开原生会话"} disabled={!state.agent}
        onPress={() => open(agentId)} />}
    </View>
    <ChatTranscript key={JSON.stringify([hostId, agentId])} theme={theme} botName={bot.name}
      messages={state.messages} loading={state.loading} error={state.error} onRetry={() => retry(n => n + 1)}
      onLoadOlder={state.onLoadOlder} loadingOlder={state.loadingOlder} />
    <View style={{ padding: 12, gap: 8, borderTopWidth: 1, borderColor: t.border }}>
      {state.queue && <Text accessibilityLiveRegion="polite" numberOfLines={2}
        style={{ color: t.foregroundMuted, fontSize: t.font.small }}>
        {state.queue.held ? "队列已暂停" : "排队中"} · {state.queue.count} 条　{state.queue.first}
      </Text>}
      {reply.error && <Notice theme={theme} tone="warning" message={reply.error}>
        {reply.uncertain && <><Button theme={theme} size="sm" label="核对发送回执" disabled={!canCheck} onPress={() => void send(true)} />
        <Button theme={theme} size="sm" label="已核对，返回编辑" disabled={reply.busy}
          onPress={() => { reply.uncertain = reply.error = undefined; reply.publish(); }} /></>}
      </Notice>}
      <TextInput accessibilityLabel="会话消息" value={reply.text} multiline editable={connected && !reply.busy && !reply.uncertain}
        placeholder={waiting ? "请先在原生会话处理审批" : "发送消息给 " + bot.name} placeholderTextColor={t.foregroundMuted}
        onChangeText={text => {
          if (!reader.current || reply.busy || reply.uncertain) return;
          reply.error = undefined;
          reply.text = text;
          reply.publish();
        }}
        onKeyPress={event => {
          if (isDraftSendShortcut(event.nativeEvent)) { event.preventDefault(); void send(); }
        }}
        style={{ minHeight: 68, maxHeight: 180, backgroundColor: t.surface1, color: t.foreground,
          borderColor: t.border, borderWidth: 1, borderRadius: 10, fontSize: t.font.body, padding: 12, textAlignVertical: "top" }} />
      <View style={{ ...row, justifyContent: "space-between" }}>
        <Text style={{ color: t.foregroundMuted, fontSize: t.font.small, flex: 1 }}>
          {reply.text.length > 100_000 ? "最多 100,000 字符" : waiting ? "等待审批" : "运行中发送会加入队列"}
        </Text>
        <Button theme={theme} variant="primary" icon="Send" label="发送" busy={reply.busy} disabled={!canSend || !!reply.uncertain}
          onPress={() => void send()} />
      </View>
    </View>
  </KeyboardAvoidingView>;
}
