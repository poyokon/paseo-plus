import type { PluginTheme } from "@getpaseo/plugin";
import { Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { Switch, Text, View } from "react-native";
import { botRuntimeSchema, type BotRecord } from "../../shared/bots";
import { Button, Notice, SegmentedControl, row } from "../ui/primitives";
import { space } from "../ui/tokens";
import { BotField, BotRuntimePicker } from "./bot-editor-modal";
import { formatBotRpcError, normalizeProviderId, transitionBotRuntime } from "./model";
import type { Bots } from "./store";

export function HandoffModal({
  bot, agentId, hostId, theme, threadBusy, threadLoading = false, threadError = null, onRetryThread, currentRuntime, handoff, onClose,
}: {
  bot: BotRecord;
  agentId?: string | null;
  hostId?: string;
  theme: PluginTheme;
  threadBusy: boolean;
  threadLoading?: boolean;
  threadError?: string | null;
  onRetryThread?: () => void;
  currentRuntime: BotRecord["runtime"];
  handoff: Bots["handoff"];
  onClose(): void;
}) {
  const toast = useToast();
  const [mode, setMode] = useState<"keep" | "edit">("keep");
  const [editedRuntime, setEditedRuntime] = useState<BotRecord["runtime"] | null>(null);
  const runtime = editedRuntime ?? currentRuntime;
  const [note, setNote] = useState("");
  const [archivePrevious, setArchive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const locked = useRef(false);
  const missingTarget = !agentId;
  const threadUnavailable = threadLoading || Boolean(threadError);
  const effectiveMode = missingTarget || threadUnavailable ? "keep" : mode;
  const blocked = missingTarget || threadUnavailable || threadBusy;

  async function submit() {
    if (blocked || locked.current || !agentId) return;
    const parsed = botRuntimeSchema.safeParse(effectiveMode === "edit" ? runtime : currentRuntime);
    if (!parsed.success) {
      setError("请选择或填写有效的模型服务商和模型名称。");
      return;
    }
    locked.current = true;
    setBusy(true);
    setError(null);
    try {
      const changeRuntime = effectiveMode === "edit" || currentRuntime.provider !== bot.runtime.provider ||
        currentRuntime.model !== bot.runtime.model || currentRuntime.thinkingOptionId !== bot.runtime.thinkingOptionId ||
        currentRuntime.modeId !== bot.runtime.modeId;
      await handoff({
        id: bot.id,
        agentId,
        runtime: changeRuntime ? parsed.data : undefined,
        note: note.trim().slice(0, 6000) || undefined,
        archivePrevious,
      });
      toast.show("已切换至新线程", { variant: "success" });
      onClose();
    } catch (failure) {
      setError(formatBotRpcError(failure, "续命失败，请稍后重试。"));
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }

  return <Modal open title="续命换线程" onOpenChange={(open) => { if (!open && !locked.current && !busy) onClose(); }}>
    <Modal.Content>
      <View style={{ gap: space.md }}>
        <View pointerEvents={threadUnavailable || busy ? "none" : "auto"} style={{ alignItems: "flex-start", opacity: threadUnavailable || busy ? 0.5 : 1 }}>
          <SegmentedControl<"keep" | "edit">
            theme={theme}
            value={effectiveMode}
            options={[["keep", "保持当前模型"], ["edit", "修改模型配置"]]}
            onChange={(next) => {
              if (threadUnavailable || busy) return;
              setEditedRuntime(null);
              setMode(next);
              setError(null);
            }}
          />
        </View>
        {effectiveMode === "edit" && (
          <BotRuntimePicker
            theme={theme}
            hostId={hostId}
            value={runtime}
            disabled={busy}
            showAdvancedOptions
            onChange={(next) => {
              setEditedRuntime((current) => {
                const base = current ?? currentRuntime;
                return normalizeProviderId(base.provider) !== normalizeProviderId(next.provider)
                  ? transitionBotRuntime(base, next)
                  : next;
              });
              setError(null);
            }}
          />
        )}
        <BotField
          theme={theme}
          label="交接备注（可选）"
          value={note}
          multiline
          editable={!busy}
          maxLength={6000}
          placeholder="可补充需要带入新线程的背景或待办事项…"
          onChangeText={setNote}
        />
        <View style={row}>
          <Switch value={archivePrevious} disabled={busy} accessibilityLabel="归档旧线程" onValueChange={setArchive} />
          <Text style={{ color: theme.colors.foreground }}>归档旧线程</Text>
        </View>
        {missingTarget && <Notice theme={theme} tone="danger" message="当前话题已失效或未选中，无法续命换线程。" />}
        {!missingTarget && threadLoading && <Notice theme={theme} tone="info" message="正在加载会话状态…" />}
        {!missingTarget && !threadLoading && threadError && (
          <Notice theme={theme} tone="danger" message={threadError}>
            {onRetryThread && <Button theme={theme} size="sm" label="重试" disabled={busy} onPress={onRetryThread} />}
          </Notice>
        )}
        {!missingTarget && !threadLoading && !threadError && threadBusy && <Notice theme={theme} tone="warning" message="请等待当前回复及审批完成后再续命。" />}
        {error && <Notice theme={theme} tone="danger" message={error} />}
        <View style={row}>
          <Button
            theme={theme}
            label="确认换线程"
            variant="primary"
            busy={busy}
            disabled={busy || blocked}
            onPress={() => void submit()}
          />
          <Button theme={theme} label="取消" disabled={busy} onPress={onClose} />
        </View>
      </View>
    </Modal.Content>
  </Modal>;
}
