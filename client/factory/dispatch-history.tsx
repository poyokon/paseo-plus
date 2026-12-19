import type { PluginTheme } from "@getpaseo/plugin";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { FACTORY_SLOT_LABELS, type FactoryRun } from "../../shared/factory";
import { createUiTokens, font, space, radius, stroke } from "../ui/tokens";
import { formatDurationMs, dispatchLabel } from "./model";

const difficulty = { routine: "常规", complex: "复杂", critical: "重大疑难" };

export function DispatchHistory({ run, theme }: { run: FactoryRun; theme: PluginTheme }) {
  const [open, setOpen] = useState(false);
  const t = createUiTokens(theme);
  const entries = run.dispatches;
  const latest = entries?.at(-1);
  if (!latest || !entries) return null;
  const muted = { fontSize: font.small, color: t.muted };
  return (
    <View style={{ borderWidth: stroke.thin, borderColor: t.border, borderRadius: radius.small }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        style={{ flexDirection: "row", alignItems: "center", gap: space.sm, padding: space.sm }}
      >
        <Text style={{ ...muted, flex: 1 }} numberOfLines={2}>
          {latest.role} · {dispatchLabel(latest)} · 返工 {run.reworkRound}/{run.maxRework}
        </Text>
        <Text style={{ color: t.foreground, fontSize: font.small }}>{open ? "收起" : "调度记录"} {entries.length} {open ? "▴" : "▾"}</Text>
      </Pressable>
      {open && [...entries].reverse().map(item => {
        const elapsed = item.finishedAt ? formatDurationMs(Date.parse(item.finishedAt) - Date.parse(item.startedAt)) :
          run.slotExecution?.id === item.executionId && run.status === "running" ? "执行中" : "耗时未知";
        const quota = item.quotaPct == null ? "额度未知" : "派发时剩余 " + Number(item.quotaPct.toFixed(1)) + "%";
        return (
          <View key={item.executionId} style={{ padding: space.sm, gap: 4, borderTopWidth: stroke.thin, borderTopColor: t.border }}>
            <Text selectable style={{ color: t.foreground, fontSize: font.small, fontWeight: "600" }}>
              {FACTORY_SLOT_LABELS[item.slot]} · {item.role} · {dispatchLabel(item)}
            </Text>
            <Text selectable style={muted}>需求 v{item.requirementRevision} · 第 {item.reworkRound + 1} 轮 · {difficulty[item.complexity]} · {item.reason}</Text>
            <Text selectable style={muted}>{item.completionRecovered ? "接续确认用时 " : ""}{elapsed} · {quota} · 末次用量（输入/输出） {item.inputTokens ?? "—"}/{item.outputTokens ?? "—"} tokens</Text>
          </View>
        );
      })}
    </View>
  );
}
