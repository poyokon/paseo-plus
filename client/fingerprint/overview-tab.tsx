import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import {
  runFingerprintRpc, targetKey, type FingerprintTarget, type FingerprintTargetSummary,
} from "../../shared/fingerprint";
import { Button, Card, SectionHeader } from "../ui/primitives";
import { useFingerprintOverview } from "./store";

type Theme = PluginSurfaceProps["theme"];

export const fingerprintStatusLabels = {
  normal: "正常", warn: "单次偏离", drift: "确认偏离",
  uncalibrated: "未录基准", error: "探测失败", running: "探测中",
};

export function useRunFingerprint() {
  const call = useRpc(runFingerprintRpc);
  const toast = useToast();
  return async (input: Parameters<typeof call>[0]) => {
    try {
      const { started } = await call(input);
      if (!started) toast.error("没有可执行的目标，请检查目标状态");
    } catch {
      toast.error("无法启动指纹探测");
    }
  };
}

function targetLabel(target: Pick<FingerprintTarget, "backend" | "model" | "effort">) {
  return `${target.model} · ${target.backend} · ${target.effort}`;
}

export function FingerprintTargetCard({ theme, item, allowRecord = false }: {
  theme: Theme;
  item: FingerprintTargetSummary;
  allowRecord?: boolean;
}) {
  const run = useRunFingerprint();
  const key = targetKey(item.target);
  const latest = item.history[0];
  const inactive = !item.target.enabled || item.status === "running";
  const color = item.status === "drift" || item.status === "error" ? theme.colors.statusDanger
    : item.status === "warn" ? theme.colors.statusWarning : theme.colors.foreground;
  return <Card theme={theme}>
    <View style={{ padding: 12, gap: 8 }}>
      <Text selectable style={{ color: theme.colors.foreground, fontWeight: "600" }}>{targetLabel(item.target)}</Text>
      <Text style={{ color }}>
        {fingerprintStatusLabels[item.status]}{item.target.enabled ? "" : " · 已停用"}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted }}>
        上次探测 {latest ? new Date(latest.at).toLocaleString() : "—"}
        {" · 距离 "}{latest?.distance?.toFixed(4) ?? "—"}{" · 阈值 "}{item.threshold?.toFixed(4) ?? "—"}
        {" · 基准轮数 "}{item.baselineCount}
      </Text>
      {latest?.error && <Text style={{ color }}>{latest.error === "insufficient" ? "有效整数不足 150 个" : "后端请求失败或超时"}</Text>}
      {latest?.closestTarget && <Text selectable style={{ color: theme.colors.foregroundMuted }}>
        最接近基准 {targetLabel(latest.closestTarget.target)} · 距离 {latest.closestTarget.distance.toFixed(4)}
      </Text>}
      {item.history.length > 0 && <Text style={{ color: theme.colors.foregroundMuted }}>最近历史</Text>}
      {item.history.slice(0, 5).map((result, index) => <Text
        key={`${result.at}:${index}`} style={{ color: theme.colors.foregroundMuted }}>
        {new Date(result.at).toLocaleString()} · {fingerprintStatusLabels[result.status]}
        {result.distance === null ? "" : ` · 距离 ${result.distance.toFixed(4)}`}
      </Text>)}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {allowRecord && <Button theme={theme} label="录制基准" disabled={inactive}
          onPress={() => void run({ action: "record", key })} />}
        <Button theme={theme} label="立即探测" disabled={inactive || !item.baselineCount}
          onPress={() => void run({ action: "probe", key })} />
      </View>
    </View>
  </Card>;
}

export function FingerprintOverviewTab({ theme }: { theme: Theme }) {
  const overview = useFingerprintOverview();
  const run = useRunFingerprint();
  return <View style={{ gap: 12 }}>
    <SectionHeader theme={theme} title="主动指纹探测监控面板" />
    <View style={{ alignItems: "flex-start" }}>
      <Button theme={theme} label="全部探测"
        disabled={!overview?.items.some((item) => item.target.enabled && item.baselineCount && item.status !== "running")}
        onPress={() => void run({ action: "all" })} />
    </View>
    {!overview && <Text style={{ color: theme.colors.foregroundMuted }}>正在连接指纹监控…</Text>}
    {overview?.items.length === 0 && <Text style={{ color: theme.colors.foregroundMuted }}>
      在插件设置的「会话指纹」中添加监控目标，然后录制基准。
    </Text>}
    {overview?.items.map((item) => <FingerprintTargetCard theme={theme} key={targetKey(item.target)} item={item} allowRecord />)}
  </View>;
}
