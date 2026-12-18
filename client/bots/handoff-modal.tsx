import type { PluginTheme } from "@getpaseo/plugin";
import { Modal } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { Switch, Text, View } from "react-native";
import { botRuntimeSchema, type BotRecord } from "../../shared/bots";
import { Button, Notice, SegmentedControl, row } from "../ui/primitives";
import { BotField } from "./bot-editor-modal";
import type { Bots } from "./store";

export function HandoffModal({ bot, theme, threadBusy, currentRuntime, handoff, onClose }: {
  bot: BotRecord; theme: PluginTheme; threadBusy: boolean; currentRuntime: BotRecord["runtime"];
  handoff: Bots["handoff"]; onClose(): void;
}) {
  const [mode, setMode] = useState<"keep" | "edit">("keep");
  const [runtime, setRuntime] = useState(currentRuntime);
  const [note, setNote] = useState("");
  const [archivePrevious, setArchive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const locked = useRef(false);

  async function submit() {
    if (threadBusy || locked.current) return;
    const parsed = botRuntimeSchema.safeParse(mode === "edit" ? runtime : currentRuntime);
    if (!parsed.success) {
      setError("请填写有效的提供者和模型标识");
      return;
    }
    locked.current = true;
    setBusy(true);
    setError(null);
    try {
      const changeRuntime = mode === "edit" || currentRuntime.provider !== bot.runtime.provider ||
        currentRuntime.model !== bot.runtime.model || currentRuntime.thinkingOptionId !== bot.runtime.thinkingOptionId ||
        currentRuntime.modeId !== bot.runtime.modeId;
      await handoff({ id: bot.id, runtime: changeRuntime ? parsed.data : undefined,
        note: note.trim().slice(0, 6000) || undefined, archivePrevious });
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "续命失败");
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }

  return <Modal open title="续命换线程" onOpenChange={(open) => { if (!open && !locked.current) onClose(); }}>
    <Modal.Content>
      <View style={{ gap: 10 }}>
        <SegmentedControl<"keep" | "edit"> theme={theme} value={mode} options={[["keep", "保持当前模型"], ["edit", "修改运行配置"]]}
          onChange={setMode} />
        {mode === "edit" && <>
          <BotField theme={theme} label="提供者标识" value={runtime.provider}
            onChangeText={(provider) => setRuntime((value) => ({ ...value, provider,
              options: provider === currentRuntime.provider ? currentRuntime.options : undefined }))} />
          <BotField theme={theme} label="模型标识" value={runtime.model}
            onChangeText={(model) => setRuntime((value) => ({ ...value, model }))} />
          <BotField theme={theme} label="思考选项（可选）" value={runtime.thinkingOptionId ?? ""}
            onChangeText={(value) => setRuntime((current) => ({ ...current, thinkingOptionId: value || undefined }))} />
          <BotField theme={theme} label="运行模式（可选）" value={runtime.modeId ?? ""}
            onChangeText={(value) => setRuntime((current) => ({ ...current, modeId: value || undefined }))} />
        </>}
        <BotField theme={theme} label="交接备注（可选）" value={note} multiline onChangeText={setNote} />
        <View style={row}>
          <Switch value={archivePrevious} accessibilityLabel="归档旧线程" onValueChange={setArchive} />
          <Text style={{ color: theme.colors.foreground }}>归档旧线程</Text>
        </View>
        {threadBusy && <Notice theme={theme} tone="warning" message="请等待当前回复及审批完成后再续命。" />}
        {error && <Notice theme={theme} tone="danger" message={error} />}
        <View style={row}>
          <Button theme={theme} label="确认换线程" variant="primary" busy={busy} disabled={busy || threadBusy}
            onPress={() => void submit()} />
          <Button theme={theme} label="取消" disabled={busy} onPress={onClose} />
        </View>
      </View>
    </Modal.Content>
  </Modal>;
}
