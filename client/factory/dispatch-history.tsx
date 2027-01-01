import { ScrollView } from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { FACTORY_PHASE_LABELS, FACTORY_PHASES, FACTORY_SLOT_LABELS, type FactoryRun } from "../../shared/factory";
import { createUiTokens, font, space, radius, stroke } from "../ui/tokens";
import { formatDurationMs, dispatchLabel, isExceptionalEvent } from "./model";

const difficulty = { routine: "常规", complex: "复杂", critical: "重大疑难" };

export function DispatchHistory({ run, theme }: { run: FactoryRun; theme: PluginTheme }) {
  const [open, setOpen] = useState(false);
  const t = createUiTokens(theme);
  const entries = run.dispatches;
  const latest = entries?.at(-1);
  if (!latest || !entries) return null;
  const activeExecutionIds = new Set<string>();
  if (run.status === "running") {
    if (run.slotExecution?.id) activeExecutionIds.add(run.slotExecution.id);
    for (const shard of run.reviewShards ?? []) {
      if (shard.status === "running") activeExecutionIds.add(shard.executionId);
    }
  }
  const parallelActive = activeExecutionIds.size > 1 ? ` · 并行 ${activeExecutionIds.size} 路` : "";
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
          {latest.role} · {dispatchLabel(latest)}{parallelActive} · 返工 {run.reworkRound}/{run.maxRework}
        </Text>
        <Text style={{ color: t.foreground, fontSize: font.small }}>{open ? "收起" : "调度记录"} {entries.length} {open ? "▴" : "▾"}</Text>
      </Pressable>
      {open && [...entries].reverse().map(item => {
        const elapsed = item.finishedAt ? formatDurationMs(Date.parse(item.finishedAt) - Date.parse(item.startedAt)) :
          activeExecutionIds.has(item.executionId) ? "执行中" : "耗时未知";
        const quota = item.quotaPct == null ? "额度未知" : "派发时剩余 " + Number(item.quotaPct.toFixed(1)) + "%";
        const shardScope = item.itemIds?.length ? ` [${item.itemIds.join(", ")}]` : item.shardId ? ` [${item.shardId}]` : "";
        return (
          <View key={item.executionId} style={{ padding: space.sm, gap: 4, borderTopWidth: stroke.thin, borderTopColor: t.border }}>
            <Text selectable style={{ color: t.foreground, fontSize: font.small, fontWeight: "600" }}>
              {`${FACTORY_SLOT_LABELS[item.slot]}${shardScope} · ${item.role} · ${dispatchLabel(item)}`}
            </Text>
            <Text selectable style={muted}>需求 v{item.requirementRevision} · 第 {item.reworkRound + 1} 轮 · {difficulty[item.complexity]} · {item.reason}</Text>
            <Text selectable style={muted}>{item.completionRecovered ? "接续确认用时 " : ""}{elapsed} · {quota} · 末次用量（输入/输出） {item.inputTokens ?? "—"}/{item.outputTokens ?? "—"} tokens</Text>
          </View>
        );
      })}
    </View>
  );
}

export function PipelineEvents({ theme, events }: { theme: PluginTheme; events: FactoryRun["events"] }) {
  const t = createUiTokens(theme);
  const [phase, setPhase] = useState<FactoryRun["phase"] | null>(null);
  const [exceptions, setExceptions] = useState(false);
  const filtered = events.filter(event => (!phase || phase === event.phase) && (!exceptions || isExceptionalEvent(event)));
  return (
    <View style={{ gap: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.xs }}>
        {[null, ...FACTORY_PHASES].map(value => (
          <Pressable key={value ?? "all"} accessibilityRole="button" accessibilityState={{ selected: phase === value }}
            onPress={() => setPhase(value)} style={{ padding: space.sm, borderRadius: radius.small,
              backgroundColor: phase === value ? t.accentSoft : t.surface1 }}>
            <Text style={{ fontSize: font.small, color: phase === value ? t.foreground : t.muted }}>
              {value ? FACTORY_PHASE_LABELS[value] : "全部阶段"}
            </Text>
          </Pressable>
        ))}
        <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: exceptions }}
          onPress={() => setExceptions(value => !value)} style={{ padding: space.sm }}>
          <Text style={{ color: exceptions ? t.danger : t.muted }}>{exceptions ? "☑" : "☐"} 仅异常</Text>
        </Pressable>
      </View>
      {!filtered.length && <Text style={{ color: t.muted }}>暂无匹配事件</Text>}
      {filtered.reverse().map(event => (
        <View key={event.id} style={{ borderTopWidth: stroke.thin, borderColor: t.border, paddingVertical: space.sm, gap: 4 }}>
          <Text selectable style={{ color: isExceptionalEvent(event) ? t.danger : t.muted, fontSize: font.small }}>
            {event.at.replace("T", " ")} · {FACTORY_PHASE_LABELS[event.phase]} · {event.slot} · {event.kind}
          </Text>
          <Text selectable style={{ color: t.foreground, lineHeight: 20 }}>{event.detail}</Text>
        </View>
      ))}
    </View>
  );
}

export function DispatchAudit({ theme, run }: { theme: PluginTheme; run: FactoryRun }) {
  const t = createUiTokens(theme);
  const widths = [150, 110, 200, 140, 260, 90, 100, 150];
  function cells(values: string[]) {
    return values.map((value, i) => <Text key={i} selectable style={{ width: widths[i], padding: space.sm,
      color: t.foreground, fontSize: font.small, lineHeight: 18 }}>{value}</Text>);
  }
  return (
    <View style={{ gap: space.md }}>
      <Text style={{ color: t.foreground, fontWeight: "700" }}>调度审计表 · {run.dispatches?.length ?? 0} 次派发（非账单口径）</Text>
      <ScrollView horizontal>
        <View>
          <View style={{ flexDirection: "row", backgroundColor: t.surface2 }}>
            {cells(["槽位 / 轮次", "角色", "模型（请求 → 实际）", "档位（请求 → 实际）", "派发原因", "剩余额度", "耗时", "末次用量（入 / 出）"])}
          </View>
          {run.dispatches?.map(item => {
            const active = run.status === "running" && (run.slotExecution?.id === item.executionId ||
              run.reviewShards?.some(shard => shard.executionId === item.executionId && shard.status === "running"));
            return (
              <View key={item.executionId} style={{ flexDirection: "row", borderBottomWidth: stroke.thin, borderColor: t.border }}>
                {cells([
                  FACTORY_SLOT_LABELS[item.slot] + " v" + item.requirementRevision + " · 返工 " + item.reworkRound +
                    (item.itemIds?.length ? " · " + item.itemIds.join(", ") : ""),
                  item.role, item.model + " → " + (item.observedModel || "—"),
                  (item.effort || "—") + " → " + (item.observedEffort || "—"), item.reason,
                  item.quotaPct == null ? "—" : Number(item.quotaPct.toFixed(1)) + "%",
                  item.finishedAt ? formatDurationMs(Date.parse(item.finishedAt) - Date.parse(item.startedAt)) : active ? "执行中" : "—",
                  (item.inputTokens ?? "—") + " / " + (item.outputTokens ?? "—"),
                ])}
              </View>
            );
          })}
        </View>
      </ScrollView>
      <Text style={{ color: t.foreground, fontWeight: "700" }}>流水线事件 · {run.events.length}</Text>
      <PipelineEvents theme={theme} events={run.events} />
    </View>
  );
}
