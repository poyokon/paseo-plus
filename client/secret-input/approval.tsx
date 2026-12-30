import type { PluginTheme } from "@getpaseo/plugin";
import { ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { Button, Notice, SectionHeader, row } from "../ui/primitives";
import { font, space } from "../ui/tokens";
import type { AgentSecretsStore } from "./store";

export function OperationApproval({ theme, store, inline }: {
  theme: PluginTheme; store: AgentSecretsStore; inline?: boolean;
}) {
  const toast = useToast();
  const pending = store.pending;

  async function decide(approve: boolean) {
    if (!pending || store.deciding) return;
    try {
      if (!await store.decide(pending.id, approve)) toast.error("请求已失效。");
    } catch {
      toast.error("无法确认请求，请检查连接。");
    }
  }

  if (pending) {
    const heading = { exec: "执行命令", write: "写入持久文件", materialize: "生成临时文件" }[pending.action];
    const caution = {
      exec: "命令可访问凭据、写入文件或联网。输出会尝试脱敏，仍可能包含敏感内容。请核对命令及全部参数。",
      write: "文件会包含明文。撤销凭据或关闭会话后，该文件仍会保留。请核对目标路径和覆盖选项。",
      materialize: "工具将获得明文文件路径。临时文件到期后由插件清理，其他程序可能在此之前读取或复制它。",
    }[pending.action];
    return <ScrollView keyboardShouldPersistTaps="handled" style={inline ? { maxHeight: 420 } : { flex: 1 }}
      contentContainerStyle={{ gap: space.md, padding: inline ? space.xs : space.lg }}>
      <SectionHeader theme={theme} title={"使用凭据 · " + heading} />
      <Notice theme={theme} message={caution} tone="warning" />
      <Text selectable style={{ fontSize: font.body, color: theme.colors.foreground }}>{pending.preview}</Text>
      <View style={row}>
        <Button theme={theme} label="拒绝" accessibilityLabel="拒绝本次使用凭据"
          disabled={store.deciding} onPress={() => void decide(false)} />
        <Button theme={theme} label="仅允许这一次" variant="primary" accessibilityLabel="确认本次使用凭据"
          disabled={store.deciding} onPress={() => void decide(true)} />
      </View>
    </ScrollView>;
  }
  return null;
}
