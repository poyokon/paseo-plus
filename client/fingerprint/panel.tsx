import { type PluginAgentPanelProps, useAgent } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { Text } from "react-native";
import { matchFingerprintTarget } from "../../shared/fingerprint";
import { FingerprintTargetCard } from "./overview-tab";
import { useFingerprintOverview } from "./store";

export function FingerprintAgentPanel({ host, theme, params }: PluginAgentPanelProps) {
  const agent = useAgent(params.agentId);
  const overview = useFingerprintOverview(host.id);
  const item = agent && overview && matchFingerprintTarget(overview.items, agent);
  return <ScrollView contentContainerStyle={{ padding: 8, minWidth: 0 }}>
    {item ? <FingerprintTargetCard theme={theme} item={item} /> :
      <Text style={{ color: theme.colors.foregroundMuted }}>{overview
        ? "请在插件设置的「会话指纹」中添加并启用与当前会话匹配的后端、模型和推理档，然后录制基准。"
        : "正在连接指纹监控…"}</Text>}
  </ScrollView>;
}
