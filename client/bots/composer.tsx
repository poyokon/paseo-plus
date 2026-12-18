import type { PluginTheme } from "@getpaseo/plugin";
import { Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useRef, useState } from "react";
import { Platform, Text, View } from "react-native";
import { Button, Notice, row } from "../ui/primitives";
import { fieldStyle, font } from "../ui/tokens";
import { formatBotRpcError } from "./model";
import type { BotHandle } from "./timeline";
import type { useBotThread } from "./store";

type KeyPressNativeEvent = {
  key: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
};

export function Composer({ theme, handle, thread, ensure, handoff, startRef, initialDraft, initialDraftVersion, onDraftChange }: {
  theme: PluginTheme; handle: BotHandle | null; thread: ReturnType<typeof useBotThread>;
  ensure(): Promise<BotHandle>; handoff?: () => void;
  startRef: React.RefObject<React.ComponentRef<typeof TextInput> | null>;
  initialDraft?: string; initialDraftVersion?: number;
  onDraftChange?: (draft: string, expected?: { text: string; version: number }) => number | void;
}) {
  const [draft, setDraft] = useState(initialDraft ?? "");
  const draftRef = useRef(draft);
  const versionRef = useRef(initialDraftVersion ?? 0);
  const mountedRef = useRef(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const locked = useRef(false);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const updateDraft = (next: string) => {
    draftRef.current = next;
    setDraft(next);
    const nextVersion = onDraftChange?.(next);
    versionRef.current = typeof nextVersion === "number" ? nextVersion : versionRef.current + 1;
  };

  async function act(key: string, action: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(key);
    setError(null);
    try {
      await action();
    } catch (failure) {
      if (mountedRef.current) setError(formatBotRpcError(failure, "操作失败"));
    } finally {
      locked.current = false;
      if (mountedRef.current) setBusy(null);
    }
  }

  const send = () => {
    const sentDraft = draft;
    const sentVersion = versionRef.current;
    const text = sentDraft.trim();
    if (!text) return;
    void act("send", async () => {
      const target = handle ?? await ensure();
      await target.send(text, { activeTurnBehavior: "queue" });
      if (draftRef.current !== sentDraft || versionRef.current !== sentVersion) return;
      onDraftChange?.("", { text: sentDraft, version: sentVersion });
      if (mountedRef.current) {
        draftRef.current = "";
        setDraft("");
      }
    });
  };

  const running = thread.agent?.status === "running" || Boolean(thread.agent?.activeTurn);
  const queue = thread.queue?.items ?? [];
  return <View style={{ padding: 12, borderTopWidth: 1, borderColor: theme.colors.border, gap: 8 }}>
    {(error || thread.queueError) && <Notice theme={theme}
      message={formatBotRpcError(error ?? thread.queueError, "操作失败")} tone="danger" />}
    {!!queue.length && <ScrollView style={{ maxHeight: 126 }} keyboardShouldPersistTaps="handled">
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>{thread.queue?.held ? "队列已暂停" : "消息队列"} · {queue.length}</Text>
      {handle && queue.map(({ id, text }) => <View key={id} style={{ ...row, flexWrap: "nowrap", minWidth: 0 }}>
        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: theme.colors.foreground }}>{text}</Text>
        <Button theme={theme} label="撤回" size="sm" disabled={!!busy} onPress={() => void act(id, async () => {
          if (!(await handle.queue.withdraw(id)).withdrawn) throw new Error("消息已离开队列，无法撤回");
        })} />
        <Button theme={theme} label="提前" size="sm" disabled={!!busy} onPress={() => void act(id, async () => {
          if (!(await handle.queue.promote(id, "steer")).promoted) throw new Error("消息已离开队列，无法提前");
        })} />
      </View>)}
    </ScrollView>}
    <View style={{ ...row, flexWrap: "nowrap", minWidth: 0, alignItems: "flex-end" }}>
      <TextInput ref={startRef} multiline submitBehavior="newline" value={draft} onChangeText={updateDraft}
        onKeyPress={(event) => {
          const native = event.nativeEvent as KeyPressNativeEvent;
          if (native.isComposing || native.keyCode === 229 || native.key !== "Enter") return;
          const modifiedSend = Boolean(native.metaKey || native.ctrlKey);
          const plainWebEnter = Platform.OS === "web" && !native.shiftKey;
          if (modifiedSend || plainWebEnter) {
            event.preventDefault();
            send();
          }
        }}
        accessibilityLabel="聊天消息" placeholder="给 Bot 发消息" placeholderTextColor={theme.colors.foregroundMuted}
        style={{ ...fieldStyle(theme), flex: 1, minWidth: 0, minHeight: 52, maxHeight: 140, textAlignVertical: "top" }} />
      <Button theme={theme} label="发送" icon="Send" variant="primary" busy={busy === "send"}
        disabled={!!busy || !draft.trim()} onPress={send} />
    </View>
    <View style={{ ...row, minWidth: 0, justifyContent: "space-between" }}>
      <View style={{ ...row, minWidth: 0 }}>
        {running && handle && <Button theme={theme} label="中断回复" icon="Square" variant="danger" size="sm"
          disabled={!!busy} onPress={() => setConfirm(true)} />}
        {handoff && <Button theme={theme} label="续命换线程" size="sm" variant="ghost" onPress={handoff} />}
        {handle && <Button theme={theme} label="刷新时间线" size="sm" variant="ghost" disabled={thread.loading}
          onPress={() => void thread.refresh()} />}
      </View>
      {Platform.OS === "web" && <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
        Enter 发送 · Shift+Enter 换行
      </Text>}
    </View>
    {confirm && handle && <Modal title="中断当前回复" open onOpenChange={(visible) => { if (!visible) setConfirm(false); }}>
      <Modal.Content>
        <Text style={{ color: theme.colors.foreground }}>将中断当前回复并重连会话。</Text>
        <View style={row}>
          <Button theme={theme} label="返回" onPress={() => setConfirm(false)} />
          <Button theme={theme} label="确认中断" variant="danger" onPress={() => {
            setConfirm(false);
            void act("reload", async () => {
              if (!await handle.reload()) throw new Error("会话重连失败");
              void thread.refresh();
            });
          }} />
        </View>
      </Modal.Content>
    </Modal>}
  </View>;
}
