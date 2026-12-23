import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, useWorkspaces } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Text, View } from "react-native";
import { botCleanupHistory, cleanupBotTask, type CleanupEntry } from "../../shared/bot-cleanup";
import type { taskOwnerLookup } from "../../shared/bot-workspaces";
import { Button, ConfirmBar, Notice, row } from "../ui/primitives";

type Target = { id: string; botId: string; createdAt: string; projectId: string; kind: "worktree" | "directory" | "local_checkout" };
type Candidate = { target: Target; label: string };

export function TaskCleanup({ theme, botId, lookup }: {
  theme: PluginTheme; botId?: string; lookup: ReturnType<typeof taskOwnerLookup>;
}) {
  const cleanup = useRpc(cleanupBotTask);
  const history = useRpc(botCleanupHistory);
  const [plan, setPlan] = useState<Candidate[]>([]);
  const [records, setRecords] = useState<CleanupEntry[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const groups = useWorkspaces({
    groupBy: ws => {
      const owner = lookup(ws);
      if (!owner || (botId && owner.bot.id !== botId) || ws.pinnedAt || ws.archivingAt ||
          ws.status !== "done" || !ws.createdAt || ws.kind === "checkout") return [];
      const target = { id: ws.id, botId: owner.bot.id, createdAt: ws.createdAt, projectId: ws.projectId, kind: ws.kind };
      return [JSON.stringify({ target, label: owner.bot.name + " · " + (ws.title || ws.name) })];
    },
  });
  async function showHistory() {
    setBusy(true);
    setError("");
    try { setRecords(await history({ botId })); }
    catch { setError("读取记录失败，请重试。"); }
    finally { setBusy(false); }
  }
  async function confirm() {
    if (busy) return;
    setBusy(true);
    const results: CleanupEntry[] = [];
    try {
      for (const item of plan) {
        if (!groups.some(group => group.key === JSON.stringify(item))) {
          setError("部分任务状态已变化，已跳过。");
          continue;
        }
        try { results.push(await cleanup(item.target)); }
        catch { setError("部分任务未能确认结果，请刷新核对。"); }
      }
    } finally {
      setRecords(results);
      setPlan([]);
      setBusy(false);
    }
  }
  return <View style={{ gap: 8 }}>
    <View style={row}>
      <Button theme={theme} size="sm" label="清理已完成" disabled={busy || !groups.length || !!plan.length} onPress={() => {
        setPlan(groups.map(group => JSON.parse(group.key) as Candidate));
        setError("");
        setRecords(undefined);
      }} />
      <Button theme={theme} size="sm" label="清理历史" disabled={busy || !!plan.length} onPress={() => void showHistory()} />
    </View>
    {plan.length > 0 && <>
      {plan.map(({ target, label }) => <View key={target.id} style={row}>
        <Text style={{ color: theme.colors.foreground }}>{label} · {target.kind === "worktree" ? "移除工作树" : "仅归档"}</Text>
        <Button theme={theme} label="排除" disabled={busy} onPress={() => setPlan(plan.filter(p => p.target.id !== target.id))} />
      </View>)}
      <ConfirmBar theme={theme} disabled={busy} message={`将核验 ${plan.length} 项。仅移除已安全合并的工作树，保留分支、本地项目目录和会话历史。无法确认安全的任务会跳过。`}
        label={busy ? "核验中…" : "确认清理"} onConfirm={() => void confirm()} onCancel={() => setPlan([])} />
    </>}
    {!!error && <Notice theme={theme} tone="danger" message={error} />}
    {records && <View style={{ gap: 6 }}>
      <Button theme={theme} label="收起历史" onPress={() => setRecords(undefined)} />
      {!records.length && <Text style={{ color: theme.colors.foregroundMuted }}>暂无清理历史</Text>}
      {records.map((item, index) => <View key={index}>
        <Text style={{ color: theme.colors.foreground }}>{item.name} · {item.message}</Text>
        <Text style={{ color: theme.colors.foregroundMuted }}>{item.automatic ? "自动" : "手动"} · {new Date(item.time).toLocaleString()}</Text>
      </View>)}
    </View>}
  </View>;
}
