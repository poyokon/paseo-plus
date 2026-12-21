import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { Text, View } from "react-native";
import type { z } from "zod";
import {
  executeWorktreeCleanup, inspectWorktree, listWorktrees, prepareWorktreeCleanup, type WorktreeRow,
} from "../../shared/worktrees";
import { Badge, Button, Card, Notice, SearchField, SegmentedControl, row } from "../ui/primitives";
import { createUiTokens, font, space } from "../ui/tokens";
import { BranchCleanup } from "./branches";
import { LocationSettingsCard } from "./location-card";

type Plan = z.output<typeof prepareWorktreeCleanup.output>;
type Outcome = z.output<typeof executeWorktreeCleanup.output>["results"];
const sources = { main: "主工作区", paseo: "普通", factory: "工厂", external: "外部", residual: "异常残留" };
const merges = { merged: "已合并", unmerged: "未合并", unknown: "合并状态未知" };
const outcomes = { success: "成功", skipped: "跳过", failed: "失败" };
type Filter = "all" | "safe" | "blocked" | "unknown";
const filters = [["all", "全部"], ["safe", "可批量"], ["blocked", "受阻"], ["unknown", "合并未知"]] as const;
const isSafe = (item: WorktreeRow) => item.merge === "merged" && item.blockers.length === 0;
const showBytes = (bytes: number | null) => bytes === null ? "未知" :
  bytes >= 1024 ** 3 ? (bytes / 1024 ** 3).toFixed(1) + " GiB" : (bytes / 1024 ** 2).toFixed(1) + " MiB";
const yesNo = (value: boolean | null) => value === null ? "未知" : value ? "有" : "无";

export function WorktreesScreen(props: PluginScreenProps) {
  return <WorktreesContent key={props.host.id} {...props} />;
}

function WorktreesContent({ host, theme }: PluginScreenProps) {
  const list = useRpc(listWorktrees);
  const detail = useRpc(inspectWorktree);
  const prepare = useRpc(prepareWorktreeCleanup);
  const execute = useRpc(executeWorktreeCleanup);
  const t = createUiTokens(theme);
  const localWorktrees = useQuery({
    queryKey: ["paseo-plus", "global-worktrees", host.id, "local"],
    queryFn: () => list({ includeRemote: false }),
    retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
  const hasLinkedWorktrees = Boolean(localWorktrees.data?.rows.some((item) => item.source !== "main"));
  const remoteWorktrees = useQuery({
    queryKey: ["paseo-plus", "global-worktrees", host.id, "remote"],
    queryFn: () => list({ includeRemote: true }),
    enabled: hasLinkedWorktrees,
    retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
  const snapshot = remoteWorktrees.data && remoteWorktrees.dataUpdatedAt >= localWorktrees.dataUpdatedAt
    ? remoteWorktrees.data
    : localWorktrees.data;
  const [query, setQuery] = useState("");
  const [showLocation, setShowLocation] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const [selected, setSelected] = useState<string[]>([]);
  const [expanded, setExpanded] = useState<string>();
  const [sizes, setSizes] = useState<Map<string, number | null>>(new Map());
  const [selection, setSelection] = useState<{ ids: string[]; batch: boolean }>();
  const [plan, setPlan] = useState<Plan>();
  const [deleteBranch, setDeleteBranch] = useState(false);
  const [results, setResults] = useState<Outcome>([]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const pending = useRef(false);
  const run = useCallback(async (label: string, action: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(label);
    setError("");
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      pending.current = false;
      setBusy("");
    }
  }, []);
  const refresh = useCallback(async () => {
    const local = await localWorktrees.refetch();
    if (local.error) throw local.error;
    setSelected([]);
    setSizes(new Map());
    if (local.data?.rows.some((item) => item.source !== "main")) {
      const remote = await remoteWorktrees.refetch();
      if (remote.error) throw remote.error;
    }
  }, [localWorktrees.refetch, remoteWorktrees.refetch]);

  const checkingRemote = !localWorktrees.isFetching && remoteWorktrees.isFetching;
  const refreshing = busy || (localWorktrees.isFetching ? "扫描本地 Worktree" : checkingRemote ? "核验远程状态" : "");
  const queryError = remoteWorktrees.error && remoteWorktrees.errorUpdatedAt >= localWorktrees.dataUpdatedAt
    ? remoteWorktrees.error.message
    : localWorktrees.error?.message;
  const displayError = error || queryError;
  const ready = plan?.items.filter(({ reason }) => !reason) ?? [];
  const total = ready.every(({ bytes }) => bytes !== null) ? ready.reduce((sum, { bytes }) => sum + (bytes ?? 0), 0) : null;
  const rows = snapshot?.rows ?? [];
  const search = query.trim().toLowerCase();
  const filtered = rows.filter((item) =>
    [item.project, item.repository, item.branch, item.path, item.head, sources[item.source]].some((value) =>
      value?.toLowerCase().includes(search),
    ) && (filter === "all" || (filter === "safe" && isSafe(item)) ||
      (filter === "blocked" && item.blockers.length > 0) || (filter === "unknown" && item.merge === "unknown")),
  );
  const groups = new Map<string, WorktreeRow[]>();
  for (const item of filtered) {
    const group = groups.get(item.projectId) ?? [];
    groups.set(item.projectId, [...group, item]);
  }
  const visibleSafe = filtered.filter(isSafe);
  const text = { color: t.foreground, fontSize: font.body };
  const muted = { color: t.muted, fontSize: font.small };
  const title = { ...text, fontWeight: "700" as const };
  const requestPlan = (ids: string[], batch: boolean, deleteLocal: boolean) => run("核验清理条件", async () => {
    const next = await prepare({ ids, batch, deleteBranch: deleteLocal });
    setSelection({ ids, batch });
    setPlan(next);
    setDeleteBranch(deleteLocal);
  });

  return <View style={{ flex: 1, backgroundColor: t.surface0 }}>
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space.lg, gap: space.md }}>
    <View style={row}>
      <Text style={{ ...title, fontSize: font.title, flex: 1 }}>Worktree 管理</Text>
      <Button theme={theme} label="默认目录" icon="Folder" expanded={showLocation} selected={showLocation}
        onPress={() => setShowLocation((open) => !open)} />
      <Button theme={theme} label="刷新" icon="RefreshCw" disabled={Boolean(refreshing)} onPress={() => void run("刷新", refresh)} />
    </View>
    {showLocation && <LocationSettingsCard host={host} theme={theme} />}
    <View style={row}>
      <Badge theme={theme} label={`全部 ${rows.length}`} />
      <Badge theme={theme} tone="success" label={`可批量 ${rows.filter(isSafe).length}`} />
      <Badge theme={theme} tone="warning" label={`受阻 ${rows.filter((item) => item.blockers.length).length}`} />
      <Badge theme={theme} label={`异常残留 ${rows.filter((item) => item.source === "residual").length}`} />
    </View>
    <SearchField theme={theme} value={query} onChangeText={setQuery} placeholder="搜索项目、路径、分支或提交" />
    <SegmentedControl<Filter> theme={theme} options={filters} value={filter} onChange={setFilter} />
    <View style={row}>
      <Button theme={theme} label="全选筛选结果中可批量项" size="sm" disabled={Boolean(busy) || visibleSafe.length === 0}
        onPress={() => setSelected(visibleSafe.map(({ id }) => id))} />
      <Button theme={theme} label="取消选择" size="sm" disabled={!selected.length} onPress={() => setSelected([])} />
      <Button theme={theme} label={`核验选中项（${selected.length}）`} size="sm" variant="danger"
        disabled={Boolean(busy) || !selected.length} onPress={() => void requestPlan(selected, true, false)} />
    </View>
    {!snapshot && localWorktrees.isFetching && <Notice theme={theme} message="正在扫描本地 Worktree…" />}
    {!!snapshot && !!refreshing && <Text accessibilityLiveRegion="polite" style={muted}>{refreshing}…</Text>}
    {!!displayError && !snapshot && <Notice theme={theme} tone="danger" message={`加载 Worktree 失败 · ${displayError}`}>
      <Button theme={theme} label="重试" disabled={Boolean(refreshing)} onPress={() => void run("刷新", refresh)} />
    </Notice>}
    {!!displayError && !!snapshot && <Notice theme={theme} tone="danger" message={displayError} />}
    {snapshot?.warnings.map((warning) => <Text key={warning} style={muted}>{warning}</Text>)}
    {results.length > 0 && <Card theme={theme}>
      <Text style={title}>本次清理结果</Text>
      {results.map((result) => <Text key={result.id} selectable style={text}>
        {outcomes[result.status]} · {result.path} · {result.message}
      </Text>)}
    </Card>}
    {snapshot && filtered.length === 0 && <Text style={muted}>没有匹配的 Worktree</Text>}
    {[...groups].map(([project, items]) => <View key={project} style={{ gap: space.sm }}>
      <Text style={title}>{items[0].project} · {items.length}</Text>
      {items.map((item) => <Card key={item.id} theme={theme} compact>
        <View style={row}>
          <Text style={{ ...title, flex: 1 }}>{item.branch || "分支未知"}</Text>
          <Badge theme={theme} label={sources[item.source]} />
          <Badge theme={theme} label={merges[item.merge]} tone={item.merge === "merged" ? "success" : "muted"} />
        </View>
        <Text selectable style={muted}>{item.path}</Text>
        <View style={row}>
          {item.source === "main" && <BranchCleanup theme={theme} target={item} onResults={setResults} />}
          {isSafe(item) && <Button theme={theme} label={selected.includes(item.id) ? "已选" : "选择"} size="sm"
            selected={selected.includes(item.id)} onPress={() => setSelected((old) => old.includes(item.id)
              ? old.filter((id) => id !== item.id) : [...old, item.id])} />}
          <Button theme={theme} label="详情" size="sm" expanded={expanded === item.id}
            onPress={() => setExpanded(expanded === item.id ? undefined : item.id)} />
          <Button theme={theme} label="清理…" size="sm" disabled={Boolean(busy) || !!item.blockers.length}
            onPress={() => void requestPlan([item.id], false, false)} />
        </View>
        {expanded === item.id && <View style={{ gap: space.sm }}>
          <Text selectable style={text}>仓库 {item.repository}{"\n"}HEAD {item.head ?? "未知"}{"\n"}最近活动 {item.activity ?? "未知"}</Text>
          <Text style={text}>修改或本地文件 {yesNo(item.dirty)} · 未推送提交 {yesNo(item.unpublished)} · 锁定 {item.locked ? "是" : "否"}</Text>
          <Text selectable style={text}>PR {item.pr ?? "未知"}</Text>
          <Text selectable style={text}>会话 {item.sessions.map(({ title, id, status }) => `${title}（${status} · ${id}）`).join("、") || "暂无记录"}</Text>
          <Text selectable style={text}>工厂任务 {item.tasks.map(({ title, id, status }) => `${title}（${status} · ${id}）`).join("、") || "暂无记录"}</Text>
          {!!item.blockers.length && <Text style={{ color: t.danger }}>阻止原因 · {item.blockers.join("、")}</Text>}
          <View style={row}>
            <Button theme={theme} label="计算磁盘占用" size="sm" disabled={Boolean(busy) || item.source === "residual"}
              onPress={() => void run("计算占用", async () => {
                const { bytes } = await detail({ id: item.id, measure: true });
                setSizes((old) => new Map(old).set(item.id, bytes));
              })} />
            {sizes.has(item.id) && <Text style={text}>{showBytes(sizes.get(item.id) ?? null)}</Text>}
          </View>
        </View>}
      </Card>)}
    </View>)}
    </ScrollView>
    <Modal title="确认清理 Worktree" open={!!plan} onOpenChange={(open) => { if (!open && !busy) setPlan(undefined); }}>
      <Modal.Content contentContainerStyle={{ gap: space.md }}>
        <Text style={text}>清理会移除选中的本地目录并归档关联工作区。会话历史将保留。分支默认保留。</Text>
        {!selection?.batch && plan?.items.some(({ row }) => row.merge !== "merged") &&
          <Text style={{ color: t.danger }}>本项合并状态未证实。确认后会保留本地分支。</Text>}
        {ready.length > 0 && <Text style={text}>{ready.length} 项可清理 · 预计释放 {showBytes(total)}</Text>}
        {plan?.items.map(({ row: item, bytes, reason, deleteBranch: removeBranch }) => <Card key={item.id} theme={theme} compact>
          <Text selectable style={title}>{item.path}</Text>
          <Text style={text}>{item.branch ?? "分支未知"} · {merges[item.merge]}</Text>
          <Text style={muted}>{reason || `预计释放 ${showBytes(bytes)} · ${item.sessions.length} 个关联会话 · ${removeBranch ? "删除本地临时分支" : "保留分支"}`}</Text>
        </Card>)}
        {plan?.token && plan.items.some(({ row, reason }) => row.merge === "merged" && !reason) && <Button theme={theme}
          label={deleteBranch ? "已选删除符合条件的本地临时分支" : "同时删除符合条件的本地临时分支"} selected={deleteBranch}
          disabled={Boolean(busy)} onPress={() => selection && void requestPlan(selection.ids, selection.batch, !deleteBranch)} />}
        {!!busy && <Text style={muted}>{busy}…</Text>}
        {!!error && <Text style={{ color: t.danger }}>{error}</Text>}
        <View style={row}>
          <Button theme={theme} label="取消" disabled={Boolean(busy)} onPress={() => setPlan(undefined)} />
          <Button theme={theme} label="确认清理" variant="danger" disabled={Boolean(busy) || !plan?.token}
            onPress={() => void run("清理", async () => {
              if (!plan?.token) return;
              const response = await execute({ token: plan.token });
              const executed = new Map(response.results.map((result) => [result.id, result]));
              setResults(plan.items.flatMap<Outcome[number]>(({ row: item, reason }) => {
                if (reason) return [{ id: item.id, path: item.path, status: "skipped" as const, message: reason }];
                const result = executed.get(item.id);
                return result ? [result] : [];
              }));
              setPlan(undefined);
              await refresh();
            })} />
        </View>
      </Modal.Content>
    </Modal>
  </View>;
}
