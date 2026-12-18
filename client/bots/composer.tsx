import type { PluginTheme } from "@getpaseo/plugin";
import { Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { Text, View } from "react-native";
import { Button, Notice, row } from "../ui/primitives";
import { fieldStyle } from "../ui/tokens";
import type { BotHandle } from "./timeline";
import type { useBotThread } from "./store";

export function Composer({ theme, handle, thread, ensure, open, edit, handoff, startRef }: {
  theme: PluginTheme; handle: BotHandle | null; thread: ReturnType<typeof useBotThread>;
  ensure(): Promise<BotHandle>; open?: () => void; edit(): void; handoff?: () => void;
  startRef: React.RefObject<React.ComponentRef<typeof TextInput> | null>;
}) {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const locked = useRef(false);

  async function act(key: string, action: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(key);
    setError(null);
    try {
      await action();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "操作失败");
    } finally {
      locked.current = false;
      setBusy(null);
    }
  }

  const send = () => {
    const text = draft.trim();
    if (!text) return;
    void act("send", async () => {
      const target = handle ?? await ensure();
      await target.send(text, { activeTurnBehavior: "queue" });
      setDraft((current) => current === draft ? "" : current);
    });
  };

  const running = thread.agent?.status === "running" || Boolean(thread.agent?.activeTurn);
  const queue = thread.queue?.items ?? [];
  return <View style={{ padding: 12, borderTopWidth: 1, borderColor: theme.colors.border, gap: 8 }}>
    {(error || thread.queueError) && <Notice theme={theme} message={error ?? thread.queueError!} tone="danger" />}
    {!!queue.length && <ScrollView style={{ maxHeight: 126 }} keyboardShouldPersistTaps="handled">
      <Text style={{ color: theme.colors.foregroundMuted }}>{thread.queue?.held ? "队列已暂停" : "消息队列"} · {queue.length}</Text>
      {handle && queue.map(({ id, text }) => <View key={id} style={row}>
        <Text numberOfLines={1} style={{ flex: 1, color: theme.colors.foreground }}>{text}</Text>
        <Button theme={theme} label="撤回" size="sm" disabled={!!busy} onPress={() => void act(id, async () => {
          if (!(await handle.queue.withdraw(id)).withdrawn) throw new Error("消息已离开队列，无法撤回");
        })} />
        <Button theme={theme} label="提前" size="sm" disabled={!!busy} onPress={() => void act(id, async () => {
          if (!(await handle.queue.promote(id, "steer")).promoted) throw new Error("消息已离开队列，无法提前");
        })} />
      </View>)}
    </ScrollView>}
    <View style={{ ...row, flexWrap: "nowrap", alignItems: "flex-end" }}>
      <TextInput ref={startRef} multiline submitBehavior="newline" value={draft} onChangeText={setDraft}
        accessibilityLabel="聊天消息" placeholder="给 Bot 发消息" placeholderTextColor={theme.colors.foregroundMuted}
        style={{ ...fieldStyle(theme), flex: 1, minHeight: 52, maxHeight: 140, textAlignVertical: "top" }} />
      <Button theme={theme} label="发送" icon="Send" variant="primary" busy={busy === "send"}
        disabled={!!busy || !draft.trim()} onPress={send} />
    </View>
    <View style={row}>
      {running && handle && <Button theme={theme} label="中断回复" icon="Square" variant="danger" size="sm"
        disabled={!!busy} onPress={() => setConfirm(true)} />}
      {open && <Button theme={theme} label="原生会话" size="sm" variant="ghost" onPress={open} />}
      <Button theme={theme} label="编辑人设" size="sm" variant="ghost" onPress={edit} />
      {handoff && <Button theme={theme} label="续命换线程" size="sm" variant="ghost" onPress={handoff} />}
      {handle && <Button theme={theme} label="刷新时间线" size="sm" variant="ghost" disabled={thread.loading}
        onPress={() => void thread.refresh()} />}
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
