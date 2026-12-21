import { openExternalUrl, type PluginHostProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  factoryCanPreserveChanges,
  isFactoryTerminalPhase,
  isFactoryPermissionWaiting,
  isFactoryWaitingRun,
  type FactoryRunSafety,
} from "../../shared/factory";
import type { FactoryPanelSpec } from "../../shared/factory-panel";
import { Badge, Button, Card, Notice, row } from "../ui/primitives";
import { createUiTokens, font, radius, space, stroke } from "../ui/tokens";
import { batchCleanupRows, batchSkipLabel, factoryControlFeedback, reviewFixRequest, saveResultHint } from "./model";
import {
  buildQuickPanelRow,
  quickPanelTitle,
  resolveQuickPanelRuns,
  type QuickPanelRowModel,
} from "./quick-panel-model";
import { useFactoryFeed } from "./store";

export type FactoryQuickPanelProps = {
  agentId: string;
  workspaceId: string;
  spec: FactoryPanelSpec;
  theme: PluginHostProps["theme"];
};

type BatchCleanupState = {
  runIds: string[];
  loading: boolean;
  safety?: FactoryRunSafety[];
  error?: string;
};

function formatError(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  const text = String(error ?? "").trim();
  return text.length > 0 ? text : fallback;
}

function DiscardButton({ theme, item, disabled, onDiscard }: {
  theme: FactoryQuickPanelProps["theme"];
  item: QuickPanelRowModel;
  disabled: boolean;
  onDiscard: () => void;
}) {
  const [pending, setPending] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useLayoutEffect(() => {
    setPending(false);
    return () => {
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [item.runId, item.run.revision, item.canDiscardDirectly, item.canConfirmDirtyDiscard, disabled]);

  function finish(commit: boolean) {
    if (timer.current === null) return;
    clearTimeout(timer.current);
    timer.current = null;
    setPending(false);
    if (commit && !disabled) onDiscard();
  }
  if (pending && !disabled) return (
    <Notice theme={theme} tone="warning" message="3 秒后放弃任务，保留已有改动。">
      <Button theme={theme} size="sm" label="撤销" onPress={() => finish(false)} />
      <Button theme={theme} size="sm" variant="danger" label="立即执行" onPress={() => finish(true)} />
    </Notice>
  );
  return (
    <Button theme={theme} size="sm" variant={item.canConfirmDirtyDiscard ? "secondary" : "ghost"}
      label={item.canDiscardDirectly ? "强制丢弃" : item.canConfirmDirtyDiscard ? "确认放弃（保留改动）" : "放弃"}
      disabled={disabled}
      onPress={() => {
        if (disabled || timer.current !== null) return;
        setPending(true);
        timer.current = setTimeout(() => finish(true), 3000);
      }} />
  );
}

export function FactoryQuickPanel({ agentId, workspaceId, spec, theme }: FactoryQuickPanelProps) {
  const feed = useFactoryFeed();
  const t = useMemo(() => createUiTokens(theme), [theme]);
  const [moreOpen, setMoreOpen] = useState(false);
  const inFlight = useRef(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<{ tone: "info" | "success" | "warning" | "danger"; message: string } | null>(null);
  const [batchCleanup, setBatchCleanup] = useState<BatchCleanupState | null>(null);
  const [batchSelected, setBatchSelected] = useState<string[] | null>(null);
  const [includeDirtyBatch, setIncludeDirtyBatch] = useState(false);
  const [batchSkips, setBatchSkips] = useState<FactoryRunSafety[]>([]);

  const readOnly = feed.connectionState !== "connected" || Boolean(feed.error);
  const title = quickPanelTitle(spec);

  const { matched, missingRunIds } = useMemo(
    () => resolveQuickPanelRuns(feed.runs, spec),
    [feed.runs, spec],
  );

  const safetyById = useMemo(() => {
    const map = new Map<string, FactoryRunSafety>();
    for (const item of batchCleanup?.safety ?? []) {
      map.set(item.runId, item);
    }
    for (const item of batchSkips) {
      map.set(item.runId, item);
    }
    return map;
  }, [batchCleanup?.safety, batchSkips]);

  const rows = useMemo(
    () => matched.map((run) => buildQuickPanelRow(run, agentId, workspaceId, safetyById.get(run.id))),
    [agentId, matched, safetyById, workspaceId],
  );

  const waitingRuns = useMemo(() => matched.filter(isFactoryWaitingRun), [matched]);
  const archivableTerminalIds = useMemo(
    () => matched.filter((run) => !run.archivedAt && isFactoryTerminalPhase(run.phase)).map((run) => run.id),
    [matched],
  );

  const panelBusy = busyKey !== null;
  const actionsDisabled = readOnly || panelBusy;

  async function runAction(
    key: string,
    fallbackError: string,
    action: () => Promise<{ tone: "info" | "success" | "warning" | "danger"; message: string }>,
  ) {
    if (actionsDisabled || inFlight.current) return;
    inFlight.current = true;
    setBusyKey(key);
    setReceipt(null);
    try {
      setReceipt(await action());
    } catch (error) {
      setReceipt({ tone: "danger", message: formatError(error, fallbackError) });
    } finally {
      inFlight.current = false;
      setBusyKey(null);
    }
  }

  function handleFix(item: QuickPanelRowModel, feedback: string) {
    void runAction("fix:" + item.runId, "提交修改要求失败", async () => {
      const updated = await feed.requestChanges({ runId: item.runId, expectedRevision: item.run.revision, feedback });
      if (updated.id !== item.runId || updated.requirementRevision <= item.run.requirementRevision) {
        throw new Error("还没确认是否开始修改，请刷新后查看。");
      }
      return { tone: "success", message: "已提交修改要求，工厂会重新检查。" };
    });
  }

  function handleAccept(item: QuickPanelRowModel) {
    if (!item.canAccept) return;
    void runAction(`accept:${item.runId}`, "验收失败", async () => {
      await feed.acceptRun({
        runId: item.runId,
        expectedRevision: item.run.revision,
        mode: item.acceptMode,
      });
      return {
        tone: "success",
        message: `「${item.title}」已保存，任务已结束。`,
      };
    });
  }

  function handleApprovePlan(item: QuickPanelRowModel) {
    if (!item.canApprovePlan) return;
    void runAction(`approve:${item.runId}`, "批准方案失败", async () => {
      await feed.approvePlan({
        runId: item.runId,
        expectedRevision: item.run.revision,
        answers: {},
      });
      return {
        tone: "success",
        message: `已批准「${item.title}」的方案`,
      };
    });
  }

  function handleResume(item: QuickPanelRowModel) {
    if (!item.canResume || !item.resumeAction) return;
    const action = item.resumeAction;
    void runAction(`control:${item.runId}`, "恢复任务失败", async () => {
      const updated = await feed.controlRun({
        runId: item.runId,
        expectedRevision: item.run.revision,
        action,
        ...(action === "resume" && factoryCanPreserveChanges(item.run)
          ? { preserveChanges: true }
          : {}),
      });
      const notice = factoryControlFeedback(action, updated);
      return {
        tone: "info",
        message: notice ? `「${item.title}」：${notice}` : `已提交「${item.title}」${item.resumeLabel ?? "操作"}`,
      };
    });
  }

  function handleSyncPrStatus(item: QuickPanelRowModel) {
    if (!item.canSyncPrStatus || feed.isRunBusy(item.runId)) return;
    void runAction(`sync-pr:${item.runId}`, "刷新 PR 状态失败", async () => {
      const result = await feed.syncPrStatus({ runId: item.runId });
      return {
        tone: "info",
        message: result.summary || `已刷新「${item.title}」的 PR 状态`,
      };
    });
  }

  function handleCloseExternalPr(item: QuickPanelRowModel, outcome: "merged" | "closed") {
    const allowed = outcome === "merged" ? item.canConfirmExternalMerge : item.canConfirmExternalClose;
    if (!allowed || feed.isRunBusy(item.runId)) return;
    const label = outcome === "merged" ? "外部合并" : "外部关闭";
    void runAction(`close-pr:${item.runId}`, `确认${label}失败`, async () => {
      await feed.closeExternalPr({ runId: item.runId, expectedRevision: item.run.revision, outcome });
      return {
        tone: "success",
        message: `已确认${label}「${item.title}」`,
      };
    });
  }

  function handleDiscardOne(item: QuickPanelRowModel) {
    if (!item.canDiscard || feed.isRunBusy(item.runId)) return;
    void runAction(`discard:${item.runId}`, "放弃任务失败", async () => {
      if (item.canDiscardDirectly) {
        await feed.discardRun({
          runId: item.runId,
          expectedRevision: item.run.revision,
          cleanupWorktree: false,
        });
        return {
          tone: "success",
          message: `已丢弃「${item.title}」（保留工作树）`,
        };
      }
      const result = await feed.discardRuns({
        runIds: [item.runId],
        ...(item.canConfirmDirtyDiscard ? { allowDirtyWorktree: true } : {}),
      });
      if (result.discardedIds.includes(item.runId)) {
        setBatchSkips((prev) => prev.filter((entry) => entry.runId !== item.runId));
        return {
          tone: "success",
          message: `已放弃并归档「${item.title}」（保留工作树）`,
        };
      }
      const skip = result.skipped.find((entry) => entry.runId === item.runId);
      if (skip) {
        setBatchSkips((prev) => [
          ...prev.filter((entry) => entry.runId !== item.runId),
          {
            runId: item.runId,
            worktreeStatus: skip.reason === "dirty_worktree" ? "dirty" : "unknown",
            skipReason: skip.reason,
          },
        ]);
      }
      const needsDirtyConfirm = skip?.reason === "dirty_worktree" || skip?.reason === "worktree_check_failed";
      return {
        tone: "warning",
        message: needsDirtyConfirm
          ? `已跳过「${item.title}」：${batchSkipLabel(skip?.reason)}（再点「确认放弃（保留改动）」可保留工作树并放弃）`
          : `已跳过「${item.title}」：${batchSkipLabel(skip?.reason)}`,
      };
    });
  }

  function handleArchiveIds(runIds: string[], label: string) {
    if (runIds.length === 0) return;
    const bounded = runIds.slice(0, 50);
    void runAction(`archive:${bounded[0]}`, "归档失败", async () => {
      const result = await feed.archiveRuns({ runIds: bounded, archived: true });
      return {
        tone: result.archivedIds.length > 0 ? "success" : "warning",
        message: `${label}：已归档 ${result.archivedIds.length} 项${
          result.skippedIds.length > 0 ? `，跳过 ${result.skippedIds.length} 项` : ""
        }`,
      };
    });
  }

  async function handleInspectBatchCleanup() {
    if (actionsDisabled || waitingRuns.length === 0) return;
    const ids = waitingRuns.map((run) => run.id);
    const nextState: BatchCleanupState = { runIds: ids, loading: true };
    setBatchCleanup(nextState);
    setBatchSelected(null);
    setIncludeDirtyBatch(false);
    setReceipt(null);
    try {
      const safety = await feed.inspectRunWorktrees(ids);
      setBatchCleanup((current) => (current === nextState ? { runIds: ids, loading: false, safety } : current));
    } catch (error) {
      setBatchCleanup((current) =>
        current === nextState
          ? { runIds: ids, loading: false, error: formatError(error, "检查工作树状态失败") }
          : current,
      );
    }
  }

  const cleanupRows = useMemo(() => {
    if (!batchCleanup) return [];
    const targetSet = new Set(batchCleanup.runIds);
    const targetRuns = waitingRuns.filter((run) => targetSet.has(run.id));
    return batchCleanupRows(targetRuns, [...(batchCleanup.safety ?? []), ...batchSkips]);
  }, [batchCleanup, batchSkips, waitingRuns]);

  const safeCleanupIds = useMemo(
    () => cleanupRows.filter((entry) => entry.safe).map((entry) => entry.runId),
    [cleanupRows],
  );
  const dirtyCleanupIds = useMemo(
    () =>
      cleanupRows
        .filter((entry) => {
          if (entry.safe) return false;
          const safety = safetyById.get(entry.runId);
          if (safety?.skipReason) {
            return safety.skipReason === "dirty_worktree" || safety.skipReason === "worktree_check_failed";
          }
          return safety?.worktreeStatus === "dirty" || safety?.worktreeStatus === "unknown";
        })
        .map((entry) => entry.runId),
    [cleanupRows, safetyById],
  );
  const selectableCleanupIds = useMemo(
    () => (includeDirtyBatch ? [...safeCleanupIds, ...dirtyCleanupIds] : safeCleanupIds),
    [dirtyCleanupIds, includeDirtyBatch, safeCleanupIds],
  );
  const selectedCleanupIds = batchSelected
    ? batchSelected.filter((id) => selectableCleanupIds.includes(id))
    : safeCleanupIds.slice(0, 50);
  const selectedIncludesDirty = selectedCleanupIds.some((id) => !safeCleanupIds.includes(id));

  function handleConfirmBatchDiscard() {
    if (actionsDisabled || batchCleanup?.loading || selectedCleanupIds.length === 0) return;
    const ids = [...selectedCleanupIds];
    const allowDirtyWorktree = selectedIncludesDirty;
    void runAction("batch-discard", "批量放弃失败", async () => {
      const result = await feed.discardRuns({
        runIds: ids,
        ...(allowDirtyWorktree ? { allowDirtyWorktree: true } : {}),
      });
      setBatchSelected([]);
      if (result.skipped.length > 0) {
        setBatchSkips((prev) => [
          ...prev,
          ...result.skipped.map(({ runId, reason }) => ({
            runId,
            worktreeStatus: reason === "dirty_worktree" ? ("dirty" as const) : ("unknown" as const),
            skipReason: reason,
          })),
        ]);
      }
      if (result.skippedIds.length === 0) {
        setBatchCleanup(null);
        setIncludeDirtyBatch(false);
      }
      return {
        tone: result.discardedIds.length > 0 ? "success" : "warning",
        message: `批量放弃并归档完成：已处理 ${result.discardedIds.length} 项，跳过 ${result.skippedIds.length} 项（工作树已保留）`,
      };
    });
  }

  if (!feed.snapshot) {
    if (feed.error || feed.connectionState === "error" || feed.connectionState === "reconnecting") {
      return (
        <Card
          theme={theme}
          compact
          tone="warning"
          style={{ marginVertical: space.xs, borderWidth: stroke.thin, borderColor: t.border }}
        >
          <Notice
            theme={theme}
            tone="warning"
            message={
              feed.error
                ? `工厂连接异常（只读）：${feed.error}`
                : "正在重新连接工厂主机（只读）…"
            }
          >
            <Button theme={theme} size="sm" icon="RefreshCw" label="刷新" onPress={() => void feed.refresh()} />
          </Notice>
        </Card>
      );
    }
    return (
      <Card
        theme={theme}
        compact
        style={{ marginVertical: space.xs, borderWidth: stroke.thin, borderColor: t.border }}
      >
        <View style={row}>
          <Icon name="Factory" size={15} color={t.muted} />
          <Text style={{ color: t.muted, fontSize: font.small }}>正在同步软件工厂任务…</Text>
        </View>
      </Card>
    );
  }

  const cleanup = feed.snapshot.settings.cleanupWorktreeOnFinish;
  return (
    <Card
      theme={theme}
      compact
      style={{
        marginVertical: space.xs,
        borderWidth: stroke.thin,
        borderColor: t.border,
        gap: space.sm,
      }}
    >
      <View style={[row, { justifyContent: "space-between" }]}>
        <View style={row}>
          <Icon name="Factory" size={15} color={t.accent} />
          <Text style={{ color: t.foreground, fontSize: font.body, fontWeight: "600" }}>{title}</Text>
          <Badge theme={theme} label={`${rows.length} 项`} tone={rows.length > 0 ? "info" : "muted"} />
        </View>
        <View style={row}>
          <Button
            theme={theme}
            size="sm"
            variant="ghost"
            icon="RefreshCw"
            label="刷新"
            disabled={panelBusy}
            onPress={() => void feed.refresh()}
          />
          <Button
            theme={theme}
            size="sm"
            variant="ghost"
            expanded={moreOpen}
            label={moreOpen ? "收起更多" : rows.some((item) => item.canAccept && item.previewUrl) ? "保存成果与更多操作" : "更多操作"}
            onPress={() => setMoreOpen((open) => !open)}
          />
          <Button theme={theme} size="sm" variant="ghost"
            icon="ExternalLink"
            label="看板"
            onPress={() => {
              feed.openOverview();
            }}
          />
        </View>
      </View>

      {readOnly ? (
        <Notice
          theme={theme}
          tone="warning"
          message={feed.error ? `工厂连接异常（只读）：${feed.error}` : "工厂重连中（只读），暂不可提交操作"}
        />
      ) : null}

      {panelBusy ? <Notice theme={theme} tone="info" message="处理中…" /> : null}
      {receipt ? <Notice theme={theme} tone={receipt.tone} message={receipt.message} /> : null}

      {moreOpen && (waitingRuns.length > 0 || archivableTerminalIds.length > 0) ? (
        <View style={row}>
          {waitingRuns.length > 0 ? (
            <Button
              theme={theme}
              size="sm"
              variant="secondary"
              label={`检查并批量放弃 (${waitingRuns.length})`}
              disabled={actionsDisabled || Boolean(batchCleanup?.loading)}
              onPress={() => void handleInspectBatchCleanup()}
            />
          ) : null}
          {archivableTerminalIds.length > 0 ? (
            <Button
              theme={theme}
              size="sm"
              variant="secondary"
              label={`批量归档终态 (${archivableTerminalIds.length})`}
              disabled={actionsDisabled}
              onPress={() => handleArchiveIds(archivableTerminalIds, "批量归档")}
            />
          ) : null}
        </View>
      ) : null}

      {moreOpen && batchCleanup ? (
        <View
          style={{
            gap: space.xs,
            padding: space.sm,
            backgroundColor: t.surface1,
            borderRadius: radius.small,
            borderWidth: stroke.thin,
            borderColor: t.border,
          }}
        >
          <View style={[row, { justifyContent: "space-between" }]}>
            <Text style={{ color: t.foreground, fontSize: font.small, fontWeight: "600" }}>
              批量放弃确认（仅软放弃并归档，保留代码与工作树）
            </Text>
            <Button
              theme={theme}
              size="sm"
              variant="ghost"
              label="收起"
              disabled={panelBusy}
              onPress={() => setBatchCleanup(null)}
            />
          </View>
          {batchCleanup.loading ? (
            <Text style={{ color: t.muted, fontSize: font.small }}>正在检查工作树安全状态…</Text>
          ) : null}
          {batchCleanup.error ? <Notice theme={theme} tone="danger" message={batchCleanup.error} /> : null}
          {!batchCleanup.loading && !batchCleanup.error ? (
            <>
              {dirtyCleanupIds.length > 0 ? (
                <Pressable
                  accessibilityRole="checkbox"
                  accessibilityLabel="包含有未提交改动或未核实工作树的任务"
                  accessibilityState={{ checked: includeDirtyBatch, disabled: actionsDisabled }}
                  disabled={actionsDisabled}
                  onPress={() => {
                    const next = !includeDirtyBatch;
                    setIncludeDirtyBatch(next);
                    if (next) {
                      const merged = [...selectedCleanupIds];
                      for (const id of dirtyCleanupIds) {
                        if (merged.length >= 50) break;
                        if (!merged.includes(id)) merged.push(id);
                      }
                      setBatchSelected(merged);
                    } else {
                      setBatchSelected(selectedCleanupIds.filter((id) => safeCleanupIds.includes(id)));
                    }
                  }}
                  style={{
                    paddingVertical: space.xs,
                    paddingHorizontal: space.sm,
                    borderRadius: radius.small,
                    backgroundColor: t.surface2,
                  }}
                >
                  <Text style={{ color: t.warning, fontSize: font.small }}>
                    {includeDirtyBatch ? "☑" : "☐"} 包含脏/未核实工作树任务（{dirtyCleanupIds.length} 项，仍保留磁盘代码）
                  </Text>
                </Pressable>
              ) : null}
              {cleanupRows.map((entry) => {
                const checked = selectedCleanupIds.includes(entry.runId);
                const selectable = selectableCleanupIds.includes(entry.runId);
                const disabled =
                  actionsDisabled || !selectable || (!checked && selectedCleanupIds.length >= 50);
                return (
                  <Pressable
                    key={entry.runId}
                    accessibilityRole="checkbox"
                    accessibilityLabel={entry.title}
                    accessibilityState={{ checked, disabled }}
                    disabled={disabled}
                    onPress={() =>
                      setBatchSelected(
                        checked
                          ? selectedCleanupIds.filter((id) => id !== entry.runId)
                          : [...selectedCleanupIds, entry.runId],
                      )
                    }
                    style={{
                      paddingVertical: space.xs,
                      paddingHorizontal: space.sm,
                      borderRadius: radius.small,
                      backgroundColor: t.surface2,
                      gap: 2,
                    }}
                  >
                    <Text style={{ color: t.foreground, fontSize: font.small }}>
                      {checked ? "☑" : "☐"} {entry.title}
                    </Text>
                    <Text style={{ color: entry.safe ? t.muted : t.warning, fontSize: font.small }}>
                      {entry.status} · {entry.worktreeLabel}
                      {entry.skipLabel ? ` · ${entry.skipLabel}` : ""}
                    </Text>
                  </Pressable>
                );
              })}
              <View style={[row, { justifyContent: "space-between", marginTop: space.xs }]}>
                <Text style={{ color: t.muted, fontSize: font.small }}>
                  已选 {selectedCleanupIds.length} 项（{selectedIncludesDirty ? "含未提交改动任务，保留工作树" : "自动跳过脏/未知工作树"}）
                </Text>
                <Button
                  theme={theme}
                  size="sm"
                  variant="primary"
                  label={`确认放弃并归档 (${selectedCleanupIds.length})`}
                  disabled={actionsDisabled || selectedCleanupIds.length === 0}
                  onPress={handleConfirmBatchDiscard}
                />
              </View>
            </>
          ) : null}
        </View>
      ) : null}

      {rows.length === 0 ? (
        <Notice theme={theme} message="当前没有符合条件的工厂任务。">
          <Button
            theme={theme}
            size="sm"
            variant="ghost"
            label="打开看板"
            onPress={() => {
              feed.openOverview();
            }}
          />
        </Notice>
      ) : (
        <View style={{ gap: space.xs }}>
          {rows.map((item) => {
            const rowBusy = busyKey !== null || feed.isRunBusy(item.runId);
            const rowDisabled = readOnly || rowBusy;
            const waitingPermission = isFactoryPermissionWaiting(item.run);
            const fixRequest = reviewFixRequest(item.run);
            const previewUrl = item.canAccept ? item.previewUrl : null;
            const showSave = item.canAccept && (!previewUrl || moreOpen);
            const subtitleParts = [
              item.projectName,
              item.branchShort,
              item.worktreeLabel,
              item.skipLabel,
            ].filter((part): part is string => Boolean(part));
            return (
              <View
                key={item.runId}
                style={{
                  padding: space.sm,
                  borderRadius: radius.small,
                  backgroundColor: t.surface1,
                  borderWidth: stroke.thin,
                  borderColor: t.border,
                  gap: space.xs,
                }}
              >
                <View style={[row, { justifyContent: "space-between" }]}>
                  <Text
                    style={{
                      color: t.foreground,
                      fontSize: font.body,
                      fontWeight: "600",
                      flexShrink: 1,
                    }}
                  >
                    {item.title}
                  </Text>
                  <View style={row}>
                    <Badge theme={theme} label={item.origin.label} tone={item.origin.tone} />
                    <Badge theme={theme} label={item.statusLabel} tone={item.statusTone} />
                    {moreOpen && item.checksLabel ? (
                      <Badge theme={theme} label={item.checksLabel} tone={item.checksTone} />
                    ) : null}
                  </View>
                </View>

                {item.summary ? (
                  <Text style={{ color: t.foreground, fontSize: font.body }}>{item.summary}</Text>
                ) : null}

                {moreOpen && subtitleParts.length > 0 ? (
                  <Text style={{ color: t.muted, fontSize: font.small }}>{subtitleParts.join(" · ")}</Text>
                ) : null}

                {moreOpen && item.verificationBlockReason ? (
                  <Text style={{ color: t.warning, fontSize: font.small }}>
                    暂不可直接验收：{item.verificationBlockReason}
                  </Text>
                ) : null}

                {item.hasPlanQuestions ? (
                  <Text style={{ color: t.warning, fontSize: font.small }}>
                    有问题需要你回答，答完就能继续。
                  </Text>
                ) : null}

                {showSave ? (
                  <Text style={{ color: t.muted, fontSize: font.small }}>{saveResultHint(item.run, cleanup)}</Text>
                ) : null}
                <View style={row}>
                  {waitingPermission ? (
                    <Button theme={theme} size="sm" variant="primary" label="查看授权请求" disabled={rowDisabled}
                      onPress={() => {
                        if (!rowDisabled && !feed.openPermission(item.runId)) {
                          setReceipt({ tone: "warning", message: "无法打开授权请求，请刷新任务。" });
                        }
                      }} />
                  ) : null}
                  {fixRequest ? (
                    <Button theme={theme} size="sm" variant="primary" label="帮我修好并检查"
                      disabled={rowDisabled} onPress={() => handleFix(item, fixRequest)} />
                  ) : null}
                  {previewUrl ? (
                    <Button theme={theme} size="sm" variant="primary" label="看效果" icon="ExternalLink"
                      onPress={() => void openExternalUrl(previewUrl).catch(() =>
                        setReceipt({ tone: "warning", message: "预览暂时打不开，仍可查看任务。" }))} />
                  ) : null}
                  {showSave ? (
                    <Button
                      theme={theme}
                      size="sm"
                      variant="primary"
                      label={item.acceptLabel}
                      disabled={rowDisabled}
                      onPress={() => handleAccept(item)}
                    />
                  ) : null}
                  {item.canApprovePlan ? (
                    <Button
                      theme={theme}
                      size="sm"
                      variant="primary"
                      label="批准方案"
                      disabled={rowDisabled}
                      onPress={() => handleApprovePlan(item)}
                    />
                  ) : null}
                  {item.canResume && item.resumeLabel && (!item.canSyncPrStatus || moreOpen) ? (
                    <Button
                      theme={theme}
                      size="sm"
                      variant="secondary"
                      label={item.resumeLabel}
                      disabled={rowDisabled}
                      onPress={() => handleResume(item)}
                    />
                  ) : null}
                  {item.canSyncPrStatus ? (
                    <Button
                      theme={theme}
                      size="sm"
                      variant="secondary"
                      label="刷新合并状态"
                      disabled={rowDisabled}
                      onPress={() => handleSyncPrStatus(item)}
                    />
                  ) : null}
                  {moreOpen && item.canConfirmExternalMerge ? (
                    <Button
                      theme={theme}
                      size="sm"
                      variant="secondary"
                      label="确认外部已合并"
                      disabled={rowDisabled}
                      onPress={() => handleCloseExternalPr(item, "merged")}
                    />
                  ) : null}
                  {moreOpen && item.canConfirmExternalClose ? (
                    <Button
                      theme={theme}
                      size="sm"
                      variant="secondary"
                      label="确认外部已关闭"
                      disabled={rowDisabled}
                      onPress={() => handleCloseExternalPr(item, "closed")}
                    />
                  ) : null}
                  {moreOpen && item.canDiscard ? (
                    <DiscardButton theme={theme} item={item} disabled={rowDisabled} onDiscard={() => handleDiscardOne(item)} />
                  ) : null}
                  {item.canArchive ? (
                    <Button
                      theme={theme}
                      size="sm"
                      variant="secondary"
                      label="归档"
                      disabled={rowDisabled}
                      onPress={() => handleArchiveIds([item.runId], `归档「${item.title}」`)}
                    />
                  ) : null}
                  {moreOpen && item.prUrl ? (
                    <Button
                      theme={theme}
                      size="sm"
                      variant="ghost"
                      icon="ExternalLink"
                      label="PR"
                      onPress={() => {
                        if (item.prUrl) {
                          void openExternalUrl(item.prUrl).catch((error) => {
                            setReceipt({ tone: "danger", message: formatError(error, "无法打开 PR 链接") });
                          });
                        }
                      }}
                    />
                  ) : null}
                  <Button
                    theme={theme}
                    size="sm"
                    variant="ghost"
                    label={item.hasPlanQuestions ? "回答问题" : item.canApprovePlan ? "查看方案" : "查看任务"}
                    onPress={() => {
                      feed.openOverview(item.runId);
                    }}
                  />
                </View>
              </View>
            );
          })}
        </View>
      )}

      {missingRunIds.length > 0 ? (
        <Text style={{ color: t.muted, fontSize: font.small }}>
          有 {missingRunIds.length} 条指定任务未在当前工厂记录中找到。
        </Text>
      ) : null}
    </Card>
  );
}
