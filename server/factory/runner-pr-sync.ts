import { access, lstat } from "node:fs/promises";
import { FACTORY_WORKSPACE_OWNER_KEY } from "../worktrees/cleanup-safety";
import type { createWorktreeManager } from "../worktrees/service";
import {
  getRunRepos,
  isFactoryTerminalPhase,
  isMultiRepoRun,
  type FactoryCleanupReceipt,
  type FactoryCloseExternalPrInput,
  type FactoryDelivery,
  type FactoryPreview,
  type FactoryRemoteDeliveryIntent,
  type FactoryRepoDelivery,
  type FactoryRepoTarget,
  type FactoryRun,
  type FactorySettings,
  type FactorySyncPrStatusInput,
  type FactorySyncPrStatusResult,
  type FactorySyncRemoteHeadInput,
} from "../../shared/factory";
import {
  GIT_FULL_SHA_RE,
  checkMergedLocalBranch,
  inspectRemotePr,
  inspectRemotePrStatus,
  isCommitAncestor,
  readCleanDeliveryHead,
  resolveProjectRepoRoot,
  type DeliveryCommandRunner,
  type RemotePrInspection,
  type RemotePrStatusTarget,
} from "./delivery";
import type { PaseoApi } from "./profiles";
import {
  applyExternalPrSync,
  completeDelivery,
  discardRun as applyDiscardRun,
  invalidateStaleEvidence,
  recordProgress,
  type ExternalPrSyncUpdate,
} from "./state-machine";
import {
  EXTERNAL_FINALIZE_HELD_PREFIX,
  EXTERNAL_PR_CLOSED_REASON,
  EXTERNAL_PR_HEAD_REASON,
  formatError,
  hasPollablePrIntent,
  isCurrentCycleDrifted,
  lastExternalFinalizeHold,
} from "./runner-prompts";
import type {
  AgentHandle,
  CriticalRemoteStep,
  RaceResult,
  RepoWorktreeMeta,
  VerifiedExternalPr,
  WorktreeMeta,
} from "./runner-types";

export interface PrSyncHost {
  readonly closed: boolean;
  readonly lastPaseo: PaseoApi | null;
  readonly cachedSettings: FactorySettings | null;
  readonly runs: Map<string, FactoryRun>;
  readonly worktreeMeta: Map<string, WorktreeMeta>;
  readonly criticalRemoteSteps: Map<string, CriticalRemoteStep>;
  readonly activePreviewSyncs: Map<string, number>;
  readonly activeLoops: Map<string, Promise<void>>;
  readonly worktreeCleanup: ReturnType<typeof createWorktreeManager>;
  readonly shutdownAbort: AbortController;
  readonly reconcileTimeoutMs: number;
  readonly exec?: DeliveryCommandRunner;
  readonly now: () => string;
  bindPaseo(paseo: PaseoApi): void;
  ensureLoaded(): Promise<void>;
  ensureWritable(): Promise<void>;
  assertOpen(): void;
  assertNoCriticalRemoteStep(runId: string, actionLabel: string): void;
  requireRun(runId: string): FactoryRun;
  readSettings(): Promise<FactorySettings>;
  enqueue<T>(runId: string, fn: () => Promise<T>): Promise<T>;
  commitRun(next: FactoryRun): Promise<FactoryRun>;
  raceWithAbort<T>(
    promise: Promise<T>,
    signal: AbortSignal,
    timeout?: { ms: number; message: string },
  ): Promise<RaceResult<T>>;
  previewMayHoldLease(
    primaryPreview: FactoryPreview | undefined,
    repoPreviews?: Record<string, FactoryPreview>,
  ): boolean;
  releaseDeliveryPreview(runId: string): Promise<void>;
  deliveryPreviewReleased(runId: string): boolean;
  inspectRecoveryAgents(
    run: FactoryRun,
    paseo: PaseoApi,
    repos: FactoryRepoTarget[],
    ownedExecution?: NonNullable<FactoryRun["slotExecution"]>,
  ): Promise<{ active: AgentHandle | null; originalIdle: AgentHandle | null }>;
  cleanupDeliveryRepo(
    runId: string,
    repo: FactoryRepoTarget,
    meta: Pick<RepoWorktreeMeta, "projectCwd" | "ownershipToken"> | undefined,
    paseo: PaseoApi,
    expectedHeadSha?: string | null,
    externalMerge?: { prUrl: string; preflight: boolean; assertIdle: () => void },
  ): Promise<FactoryCleanupReceipt>;
  recordCleanupReceipts(runId: string, receipts: FactoryCleanupReceipt[]): Promise<void>;
  cleanupInvestigationWorkspaces(
    run: FactoryRun,
    paseo: PaseoApi,
    enabled: boolean,
    bestEffort?: boolean,
  ): Promise<FactoryRun>;
}

export function isPrPollCandidate(run: FactoryRun): boolean {
  if (!hasPollablePrIntent(run) || run.delivery?.prState === "closed") return false;
  const detail = lastExternalFinalizeHold(run)?.detail;
  return (
    detail !== EXTERNAL_FINALIZE_HELD_PREFIX + EXTERNAL_PR_CLOSED_REASON &&
    detail !== EXTERNAL_FINALIZE_HELD_PREFIX + EXTERNAL_PR_HEAD_REASON
  );
}

export async function holdExternalFinalize(
  host: Pick<PrSyncHost, "requireRun" | "commitRun" | "now">,
  runId: string,
  reason: string,
): Promise<FactoryRun> {
  const current = host.requireRun(runId);
  const detail = EXTERNAL_FINALIZE_HELD_PREFIX + reason.slice(0, 360);
  if (lastExternalFinalizeHold(current)?.detail === detail) return current;
  return host.commitRun(recordProgress(current, "host", "external_finalize_held", detail, host.now()));
}

export async function resolveGitCommandCwd(
  host: Pick<PrSyncHost, "worktreeMeta" | "lastPaseo">,
  run: FactoryRun,
  projectId: string,
  preferredCwd: string | null | undefined,
  paseo?: PaseoApi | null,
): Promise<string | null> {
  const candidates: string[] = [];
  if (preferredCwd?.trim()) candidates.push(preferredCwd.trim());
  const meta = host.worktreeMeta.get(run.id);
  if (projectId === run.projectId && meta?.projectCwd?.trim()) {
    candidates.push(meta.projectCwd.trim());
  }
  const activePaseo = paseo ?? host.lastPaseo;
  if (activePaseo && typeof activePaseo.projects?.list === "function") {
    try {
      const { projects } = await activePaseo.projects.list();
      const matched = projects.find((entry) => entry.projectId === projectId);
      if (matched?.projectRootPath?.trim()) {
        candidates.push(matched.projectRootPath.trim());
      }
    } catch {}
  }
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      await access(candidate);
      return candidate;
    } catch {}
  }
  return null;
}

export function buildPrSyncTargets(
  run: FactoryRun,
): Array<{ target: Omit<RemotePrStatusTarget, "cwd">; preferredCwd: string }> {
  const intents = (run.remoteDelivery ?? []).filter(
    (intent) =>
      typeof intent.prNumber === "number" &&
      !run.delivery?.repos?.some((repo) => repo.skipped && repo.projectId === intent.projectId),
  );
  if (run.remoteDelivery?.length) {
    const deliveryByRepo = new Map((run.delivery?.repos ?? []).map((item) => [item.projectId, item]));
    const repoById = new Map(getRunRepos(run).map((item) => [item.projectId, item]));
    return intents.map((intent) => {
      const saved = isMultiRepoRun(run) ? deliveryByRepo.get(intent.projectId) : run.delivery;
      const repo = repoById.get(intent.projectId);
      return {
        preferredCwd: intent.projectCwd,
        target: {
          projectId: intent.projectId,
          prNumber: intent.prNumber!,
          prUrl: saved?.prUrl ?? repo?.prUrl ?? (isMultiRepoRun(run) ? null : run.prUrl) ?? null,
          platform: intent.platform,
          host: intent.host,
          slug: intent.slug,
          branch: intent.branch,
          targetBranch: intent.targetBranch,
          expectedHeadSha: intent.headSha,
        },
      };
    });
  }
  if (isMultiRepoRun(run)) {
    const deliveryByRepo = new Map((run.delivery?.repos ?? []).map((item) => [item.projectId, item]));
    const results: Array<{ target: Omit<RemotePrStatusTarget, "cwd">; preferredCwd: string }> = [];
    for (const repo of getRunRepos(run)) {
      const saved = deliveryByRepo.get(repo.projectId);
      if (saved?.skipped) continue;
      const prNumber = saved?.prNumber ?? repo.prNumber ?? null;
      if (typeof prNumber !== "number") continue;
      results.push({
        preferredCwd: repo.cwd,
        target: {
          projectId: repo.projectId,
          prNumber,
          prUrl: saved?.prUrl ?? repo.prUrl ?? null,
          platform: saved?.prPlatform ?? repo.prPlatform ?? null,
          branch: saved?.branch ?? repo.branch ?? null,
          targetBranch: saved?.targetBranch ?? repo.baseBranch ?? null,
          expectedHeadSha: saved?.commitSha ?? null,
        },
      });
    }
    return results;
  }
  const prNumber = run.delivery?.prNumber ?? run.prNumber ?? null;
  if (typeof prNumber !== "number") return [];
  return [
    {
      preferredCwd: run.cwd,
      target: {
        projectId: run.projectId,
        prNumber,
        prUrl: run.delivery?.prUrl ?? run.prUrl ?? null,
        platform: run.delivery?.prPlatform ?? run.prPlatform ?? null,
        branch: run.branch ?? null,
        targetBranch: run.delivery?.targetBranch ?? run.baseBranch ?? null,
        expectedHeadSha: run.delivery?.commitSha ?? run.build?.commitSha ?? null,
      },
    },
  ];
}

export async function syncPrStatus(
  host: PrSyncHost,
  input: FactorySyncPrStatusInput,
  paseo?: PaseoApi | null,
  pollSignal?: AbortSignal,
): Promise<FactorySyncPrStatusResult> {
  if (paseo) host.bindPaseo(paseo);
  await host.ensureLoaded();
  const snapshot = host.requireRun(input.runId);
  if (snapshot.executionKind !== "git-code") {
    throw new Error("非 Git 任务无需刷新 PR 状态");
  }
  if (isFactoryTerminalPhase(snapshot.phase)) {
    return { run: structuredClone(snapshot), changed: false, summary: "任务已处于终态" };
  }
  if (snapshot.status === "running" || snapshot.remoteActivity || host.criticalRemoteSteps.has(snapshot.id)) {
    throw new Error("任务正在执行远端操作，请稍后再刷新 PR 状态");
  }
  const targets = buildPrSyncTargets(snapshot);
  if (targets.length === 0) {
    throw new Error("当前任务尚未关联 PR 编号，无法刷新");
  }
  const capturedRevision = snapshot.revision;
  const updates: ExternalPrSyncUpdate[] = [];
  const verified: VerifiedExternalPr[] = [];
  const unavailable: string[] = [];
  const mismatches: string[] = [];
  for (const { target, preferredCwd } of targets) {
    host.assertOpen();
    pollSignal?.throwIfAborted();
    const cwd = await resolveGitCommandCwd(host, snapshot, target.projectId, preferredCwd, paseo);
    if (!cwd) {
      unavailable.push(`#${target.prNumber}（仓库目录不存在）`);
      continue;
    }
    const signal = AbortSignal.any([
      AbortSignal.timeout(host.reconcileTimeoutMs),
      host.shutdownAbort.signal,
      ...(pollSignal ? [pollSignal] : []),
    ]);
    const raced = await host.raceWithAbort(inspectRemotePrStatus({ ...target, cwd }, host.exec, signal), signal);
    host.assertOpen();
    pollSignal?.throwIfAborted();
    if (raced.aborted) {
      unavailable.push(`#${target.prNumber}（请求超时）`);
      continue;
    }
    const check = raced.value;
    if (!check.ok) {
      if (pollSignal && /\b(?:403|429)\b|rate.limit|too many requests/i.test(check.reason)) {
        throw new Error("PR polling rate limited");
      }
      if (check.status === "mismatch") {
        mismatches.push(`#${target.prNumber}（${check.reason}）`);
      } else {
        unavailable.push(`#${target.prNumber}（${check.reason}）`);
      }
      continue;
    }
    if (
      check.status === "merged" &&
      !check.headShaMismatch &&
      check.headSha &&
      check.headSha.toLowerCase() === target.expectedHeadSha?.toLowerCase()
    ) {
      verified.push({
        projectId: check.projectId,
        platform: check.platform,
        projectCwd: cwd,
        branch: target.branch ?? null,
        targetBranch: target.targetBranch ?? null,
        expectedHeadSha: target.expectedHeadSha,
        remote: check,
      });
    }
    updates.push({
      projectId: check.projectId,
      prUrl: check.prUrl,
      prNumber: check.prNumber,
      platform: check.platform,
      branch: target.branch,
      targetBranch: target.targetBranch,
      state: check.status === "closed_unmerged" ? "closed" : check.status,
      merged: check.status === "merged",
      headSha: check.headSha ?? null,
      mergeCommitSha: check.mergeCommitSha ?? null,
      headShaMismatch: check.headShaMismatch,
    });
  }
  return host.enqueue(input.runId, async () => {
    pollSignal?.throwIfAborted();
    const latest = host.runs.get(input.runId);
    if (!latest) throw new Error(`未找到工厂任务：${input.runId}`);
    if (
      latest.revision !== capturedRevision ||
      isFactoryTerminalPhase(latest.phase) ||
      latest.status === "running" ||
      latest.remoteActivity ||
      host.criticalRemoteSteps.has(latest.id)
    ) {
      return { run: structuredClone(latest), changed: false, summary: "任务状态已变更，请重试刷新" };
    }
    if (updates.length === 0) {
      const reasons = [...mismatches, ...unavailable].join("；") || "无可用结果";
      const saved =
        pollSignal && mismatches.length
          ? await holdExternalFinalize(host, latest.id, EXTERNAL_PR_HEAD_REASON)
          : latest;
      return {
        run: structuredClone(saved),
        changed: saved.revision !== latest.revision,
        summary: `未能更新 PR 状态（已保留原状态）：${reasons}`,
      };
    }
    const next = applyExternalPrSync(latest, updates, host.now());
    const changed = next !== latest;
    let saved = changed ? await host.commitRun(next) : structuredClone(latest);
    const mergedCount = updates.filter((item) => item.merged).length;
    const closedCount = updates.filter((item) => item.state === "closed" && !item.merged).length;
    if (pollSignal) {
      pollSignal.throwIfAborted();
      const expected = getRunRepos(latest).filter(
        (repo) => !latest.delivery?.repos?.some((item) => item.projectId === repo.projectId && item.skipped),
      );
      const ids = new Set(verified.map((entry) => entry.projectId));
      const fullyMerged =
        expected.length > 0 &&
        expected.length === verified.length &&
        ids.size === verified.length &&
        expected.every((repo) => ids.has(repo.projectId));
      if (fullyMerged) {
        try {
          saved = await finishExternalMerge(host, saved, verified, paseo, true, undefined, pollSignal);
        } catch (error) {
          if (!pollSignal.aborted && !host.closed) {
            saved = await holdExternalFinalize(host, saved.id, formatError(error));
          }
        }
      } else if (
        closedCount ||
        mismatches.length ||
        updates.some((item) => item.headShaMismatch) ||
        mergedCount === targets.length
      ) {
        const reason = closedCount ? EXTERNAL_PR_CLOSED_REASON : EXTERNAL_PR_HEAD_REASON;
        saved = await holdExternalFinalize(host, saved.id, reason);
      }
    }
    const parts: string[] = [];
    if (mergedCount === targets.length) {
      parts.push(
        targets.length === 1
          ? `PR #${updates[0]!.prNumber} 已合并，可确认收尾`
          : `全部 ${mergedCount} 个 PR 已合并，可确认收尾`,
      );
    } else if (mergedCount > 0) {
      parts.push(`已合并 ${mergedCount}/${targets.length}`);
    }
    if (closedCount > 0) parts.push(`${closedCount} 个 PR 已关闭未合并`);
    if (parts.length === 0) {
      parts.push(
        targets.length === 1
          ? `PR #${updates[0]!.prNumber} 当前为${updates[0]!.state === "draft" ? "草稿" : "开放"}状态`
          : `已检查 ${updates.length} 个 PR，均为开放状态`,
      );
    }
    if (mismatches.length > 0) parts.push(`不匹配：${mismatches.join("；")}`);
    if (unavailable.length > 0) parts.push(`未达：${unavailable.join("；")}`);
    return { run: saved, changed: saved.revision !== latest.revision, summary: parts.join("；") };
  });
}

export async function syncRemoteHead(
  host: PrSyncHost,
  input: FactorySyncRemoteHeadInput,
): Promise<FactoryRun> {
  await host.ensureWritable();
  host.assertNoCriticalRemoteStep(input.runId, "同步远端 HEAD");
  return host.enqueue(input.runId, async () => {
    host.assertNoCriticalRemoteStep(input.runId, "同步远端 HEAD");
    const current = host.requireRun(input.runId);
    if (current.revision !== input.expectedRevision) {
      throw new Error(
        `任务状态已变更（当前版本 v${current.revision}，请求版本 v${input.expectedRevision}），请刷新后重试`,
      );
    }
    if (isFactoryTerminalPhase(current.phase)) {
      throw new Error(`任务已处于终态（${current.phase}），无法同步远端 HEAD`);
    }
    if (current.phase !== "review" && current.phase !== "build") {
      throw new Error(`当前阶段（${current.phase}）无法同步远端 HEAD`);
    }
    if (current.status === "running") {
      throw new Error("任务正在运行，请先等待或暂停后再同步远端 HEAD");
    }
    if (current.remoteActivity) {
      throw new Error("当前存在进行中的远端交付操作，请稍后再试");
    }
    const intents = current.remoteDelivery ?? [];
    if (intents.length === 0) {
      throw new Error("当前任务没有已保存的远端交付意图，无法同步");
    }

    const repos = getRunRepos(current);
    const verified: Array<{ intent: FactoryRemoteDeliveryIntent; remote: RemotePrInspection; changed: boolean }> = [];
    for (const intent of intents) {
      host.assertOpen();
      const repo = repos.find((item) => item.projectId === intent.projectId);
      if (
        !repo ||
        repo.workspaceId !== intent.workspaceId ||
        repo.cwd !== intent.cwd ||
        repo.branch !== intent.branch ||
        repo.baseSha !== intent.baseSha
      ) {
        throw new Error(`${intent.projectId}：工作区归属或基线已变化`);
      }
      const signal = AbortSignal.any([
        AbortSignal.timeout(host.reconcileTimeoutMs),
        host.shutdownAbort.signal,
      ]);
      const result = await host.raceWithAbort(
        inspectRemotePr(intent, host.exec, intent.projectCwd, signal),
        signal,
      );
      host.assertOpen();
      if (result.aborted) throw new Error("远端对账超时，可重试");
      const remote = result.value;
      if (remote.state !== "open" || remote.merged) {
        throw new Error(`${intent.projectId}：PR #${intent.prNumber} 已关闭或已合并，无法同步远端 HEAD`);
      }
      if (!remote.headSha || !GIT_FULL_SHA_RE.test(remote.headSha)) {
        throw new Error(`${intent.projectId}：远端 PR HEAD SHA 无效`);
      }
      const localHead = await readCleanDeliveryHead(host.exec, repo.cwd);
      if (!localHead) {
        throw new Error(`${intent.projectId}：本地工作树存在未提交改动，请先清理后再同步远端 HEAD`);
      }
      const changed = remote.headSha.toLowerCase() !== intent.headSha.toLowerCase();
      if (changed) {
        const isAncestor = await isCommitAncestor(repo.cwd, remote.headSha, host.exec);
        if (!isAncestor) {
          throw new Error(
            `${intent.projectId}：本地 HEAD（${localHead.slice(0, 8)}）尚未包含远端提交 ${remote.headSha.slice(0, 8)}，请先在对应 worktree 拉取或快进后再同步`,
          );
        }
      }
      verified.push({ intent, remote, changed });
    }

    const nowIso = host.now();
    const anyChanged = verified.some((item) => item.changed);
    const nextIntents = verified.map(({ intent, remote }) => ({
      ...intent,
      headSha: remote.headSha!,
      step: "create" as const,
      previousHeadSha: undefined,
    }));
    const wasPausedByReconcile =
      current.status === "interrupted" && Boolean(current.lastError?.startsWith("远端对账暂停："));
    const wasDrifted = isCurrentCycleDrifted(current.events);
    let next = current;

    if (anyChanged) {
      const changes = verified
        .filter((item) => item.changed)
        .map(({ intent, remote }) => `${intent.projectId}: ${intent.headSha.slice(0, 8)} → ${remote.headSha!.slice(0, 8)}`)
        .join("，");
      const detail = `已人工确认同步远端 HEAD（${changes}），旧验证证据已失效，请重新检查/复核`;
      next = recordProgress(next, "user", "remote_head_synced", detail, nowIso);
      invalidateStaleEvidence(next);
      next.remoteDelivery = nextIntents;
      if (next.delivery && !next.delivery.merged) {
        if (isMultiRepoRun(next) && next.delivery.repos) {
          const changedIds = new Set(
            verified.filter((item) => item.changed).map((item) => item.intent.projectId),
          );
          next.delivery = {
            ...next.delivery,
            commitSha: null,
            repos: next.delivery.repos.map((repo) =>
              changedIds.has(repo.projectId) && !repo.merged ? { ...repo, commitSha: null } : repo,
            ),
          };
        } else {
          next.delivery = { ...next.delivery, commitSha: null };
        }
      }
    } else {
      const intentsChanged = intents.some(
        (intent, index) => intent.step !== nextIntents[index]!.step || intent.previousHeadSha !== undefined,
      );
      if (wasPausedByReconcile || wasDrifted || intentsChanged) {
        next = recordProgress(
          next,
          "user",
          "remote_delivery_reconciled",
          "远端 PR HEAD 与已保存记录一致，已确认对账通过",
          nowIso,
        );
        next.remoteDelivery = nextIntents;
      }
    }

    if (wasPausedByReconcile) {
      if (next === current) {
        next = recordProgress(next, "user", "remote_delivery_reconciled", "远端对账通过，可续跑", nowIso);
      }
      next.lastError = null;
      if (next.phase === "review") {
        next.status = "ready";
        next.activeSlot = null;
        next.activeAgentId = null;
      }
    }

    if (next === current) return structuredClone(current);
    const committed = await host.commitRun(next);
    if (anyChanged) {
      await host.releaseDeliveryPreview(current.id).catch(() => {});
    }
    return committed;
  });
}

export async function closeExternalPr(
  host: PrSyncHost,
  input: FactoryCloseExternalPrInput,
  paseo?: PaseoApi | null,
): Promise<FactoryRun> {
  await host.ensureWritable();
  if (paseo) host.bindPaseo(paseo);
  host.assertNoCriticalRemoteStep(input.runId, "确认外部 PR 状态");
  return host.enqueue(input.runId, async () => {
    host.assertNoCriticalRemoteStep(input.runId, "确认外部 PR 状态");
    const current = host.requireRun(input.runId);
    if (current.revision !== input.expectedRevision) {
      throw new Error(
        `任务状态已变更（当前版本 v${current.revision}，请求版本 v${input.expectedRevision}），请刷新后重试`,
      );
    }
    if (isFactoryTerminalPhase(current.phase)) {
      throw new Error(`任务已处于终态（${current.phase}），无法重复收尾`);
    }
    if (current.status === "running") {
      throw new Error("任务正在运行，请先等待或暂停后再确认外部 PR 状态");
    }
    if (current.remoteActivity) {
      throw new Error("当前存在进行中的远端交付操作，请稍后再试");
    }
    const intents = current.remoteDelivery ?? [];
    const repos = getRunRepos(current);
    const verified: VerifiedExternalPr[] = [];

    if (intents.length > 0) {
      for (const intent of intents) {
        if (current.delivery?.repos?.some((item) => item.skipped && item.projectId === intent.projectId)) continue;
        host.assertOpen();
        const repo = repos.find((item) => item.projectId === intent.projectId);
        if (
          !repo ||
          repo.workspaceId !== intent.workspaceId ||
          repo.cwd !== intent.cwd ||
          repo.branch !== intent.branch ||
          repo.baseSha !== intent.baseSha
        ) {
          throw new Error(`${intent.projectId}：工作区归属或基线已变化`);
        }
        if (typeof intent.prNumber !== "number") {
          throw new Error(`${intent.projectId}：缺少 PR 编号，无法确认外部状态`);
        }
        const signal = AbortSignal.any([
          AbortSignal.timeout(host.reconcileTimeoutMs),
          host.shutdownAbort.signal,
        ]);
        const result = await host.raceWithAbort(
          inspectRemotePr(intent, host.exec, intent.projectCwd, signal),
          signal,
        );
        host.assertOpen();
        if (result.aborted) throw new Error("远端对账超时，可重试");
        const remote = result.value;
        if (input.outcome === "merged") {
          if (remote.merged !== true || remote.state !== "closed") {
            throw new Error(`${intent.projectId}：PR #${intent.prNumber} 尚未合并（当前状态：${remote.state}）`);
          }
        } else if (remote.state !== "closed" || remote.merged) {
          throw new Error(`${intent.projectId}：PR #${intent.prNumber} 当前不是未合并关闭状态`);
        }
        verified.push({
          projectId: intent.projectId,
          platform: intent.platform,
          projectCwd: intent.projectCwd,
          branch: intent.branch,
          targetBranch: intent.targetBranch,
          expectedHeadSha: intent.headSha,
          remote,
        });
      }
    } else {
      const legacyTargets = buildPrSyncTargets(current);
      const expectedRepoCount = isMultiRepoRun(current)
        ? repos.filter(
            (repo) => !current.delivery?.repos?.find((item) => item.projectId === repo.projectId)?.skipped,
          ).length
        : 1;
      if (legacyTargets.length === 0 || legacyTargets.length < expectedRepoCount) {
        throw new Error("当前任务没有已保存的远端交付意图或完整 PR 编号，无法确认外部 PR 状态");
      }
      for (const { target, preferredCwd } of legacyTargets) {
        host.assertOpen();
        const cwd = await resolveGitCommandCwd(host, current, target.projectId, preferredCwd, paseo);
        if (!cwd) {
          throw new Error(`${target.projectId}：无法定位本地仓库目录以核验 PR #${target.prNumber}`);
        }
        const signal = AbortSignal.any([
          AbortSignal.timeout(host.reconcileTimeoutMs),
          host.shutdownAbort.signal,
        ]);
        const raced = await host.raceWithAbort(
          inspectRemotePrStatus({ ...target, cwd }, host.exec, signal),
          signal,
        );
        host.assertOpen();
        if (raced.aborted) throw new Error("远端对账超时，可重试");
        const check = raced.value;
        if (!check.ok) {
          throw new Error(`${target.projectId}：PR #${target.prNumber} 核验失败（${check.reason}）`);
        }
        if (input.outcome === "merged") {
          if (check.status !== "merged") {
            throw new Error(`${target.projectId}：PR #${target.prNumber} 尚未合并（当前状态：${check.status}）`);
          }
        } else if (check.status !== "closed_unmerged") {
          throw new Error(`${target.projectId}：PR #${target.prNumber} 当前不是未合并关闭状态`);
        }
        verified.push({
          projectId: check.projectId,
          platform: check.platform,
          projectCwd: cwd,
          branch: target.branch ?? null,
          targetBranch: target.targetBranch ?? null,
          expectedHeadSha: target.expectedHeadSha ?? null,
          remote: {
            prUrl: check.prUrl,
            prNumber: check.prNumber,
            headSha: check.headSha,
            mergeCommitSha: check.mergeCommitSha,
          },
        });
      }
    }

    const nowIso = host.now();
    const note = input.note?.trim();
    if (input.outcome === "merged") {
      const expected = repos.filter(
        (repo) => !current.delivery?.repos?.some((item) => item.projectId === repo.projectId && item.skipped),
      );
      if (
        !expected.length ||
        verified.length !== expected.length ||
        expected.some((repo) => !verified.some((entry) => entry.projectId === repo.projectId))
      ) {
        throw new Error("无法确认全部仓库的 PR 合并状态");
      }
      return finishExternalMerge(host, current, verified, paseo ?? host.lastPaseo, false, note);
    }

    const reason = note ? `已人工确认外部关闭（PR 未合并）：${note}` : "已人工确认外部关闭（PR 未合并）";
    const canceled = applyDiscardRun(current, input.expectedRevision, reason, nowIso);
    canceled.lastError = null;
    const committed = await host.commitRun(canceled);
    await host.releaseDeliveryPreview(current.id).catch(() => {});
    return committed;
  });
}

export async function cleanupExternalMerge(
  host: PrSyncHost,
  run: FactoryRun,
  verified: VerifiedExternalPr[],
  settings: FactorySettings,
  paseo: PaseoApi | null | undefined,
  automatic: boolean,
  pollSignal?: AbortSignal,
): Promise<{ receipts: Map<string, FactoryCleanupReceipt> }> {
  const repos = getRunRepos(run);
  const receipts = new Map<string, FactoryCleanupReceipt>();
  const assertIdle = () => {
    host.assertOpen();
    pollSignal?.throwIfAborted();
    const latest = host.requireRun(run.id);
    if (
      latest.revision !== run.revision ||
      latest.remoteActivity ||
      latest.status === "running" ||
      latest.activeAgentId ||
      host.criticalRemoteSteps.has(run.id) ||
      host.activePreviewSyncs.has(run.id) ||
      (automatic &&
        (!host.cachedSettings?.autoFinalizeMergedPr ||
          !isPrPollCandidate(latest) ||
          latest.recoveryPending ||
          host.activeLoops.has(run.id)))
    ) {
      throw new Error("任务状态已变化、存在活跃操作或自动收尾已关闭");
    }
  };
  const checkHostActivity = async () => {
    if (!paseo?.agents?.list || !paseo.terminals?.list) throw new Error("无法核实活跃会话或终端");
    const investigation = run.investigationWorkspaces.map((workspace) => ({
      ...repos[0]!,
      cwd: workspace.cwd ?? "",
      workspaceId: workspace.workspaceId,
      worktreeIsolated: false,
    }));
    const workspaces = [...repos, ...investigation];
    const signal = AbortSignal.any([
      host.shutdownAbort.signal,
      AbortSignal.timeout(host.reconcileTimeoutMs),
      ...(pollSignal ? [pollSignal] : []),
    ]);
    const activity = await host.raceWithAbort(
      Promise.all([
        host.inspectRecoveryAgents(run, paseo, workspaces),
        ...workspaces
          .flatMap(({ workspaceId, cwd, worktreeIsolated }) => [
            paseo.terminals.list({ workspaceId }),
            ...(worktreeIsolated && cwd ? [paseo.terminals.list({ cwd })] : []),
          ])
          .map(async (request) => {
            const page = await request;
            if (page.entries.length) throw new Error("存在终端占用");
          }),
      ]),
      signal,
    );
    if (activity.aborted) throw new Error("核对会话或终端超时");
    assertIdle();
  };
  const ensureIdle = async (): Promise<string | undefined> => {
    try {
      assertIdle();
      await checkHostActivity();
    } catch (error) {
      if (automatic) throw error;
      return formatError(error);
    }
  };
  const idleReason = await ensureIdle();
  const plans = [];
  for (const entry of verified) {
    const repo = repos.find((item) => item.projectId === entry.projectId)!;
    const intent = run.remoteDelivery?.find((item) => item.projectId === entry.projectId);
    const expectedHeadSha = entry.expectedHeadSha?.toLowerCase();
    let reason = idleReason;
    if (
      !repo.worktreeIsolated ||
      repo.workspaceId === run.originWorkspaceId ||
      !entry.branch ||
      entry.branch !== repo.branch ||
      !expectedHeadSha ||
      !GIT_FULL_SHA_RE.test(expectedHeadSha) ||
      entry.remote.headSha?.toLowerCase() !== expectedHeadSha ||
      (intent &&
        (intent.workspaceId !== repo.workspaceId ||
          intent.cwd !== repo.cwd ||
          intent.branch !== repo.branch ||
          intent.baseSha !== repo.baseSha ||
          intent.requirementRevision !== run.requirementRevision))
    ) {
      reason = "无法核实隔离工作树归属或 PR HEAD";
    }
    if (
      !reason &&
      !settings.releasePreviewOnFinish &&
      host.previewMayHoldLease(
        run.preview ?? undefined,
        Object.fromEntries(repos.flatMap((item) => (item.preview ? [[item.projectId, item.preview]] : []))),
      )
    ) {
      reason = "Preview 占用尚未解除";
    }
    const skipped = (skipReason: string): FactoryCleanupReceipt => ({
      workspaceId: repo.workspaceId,
      status: "skipped",
      reason: skipReason,
      localBranchDeleted: false,
      localBranchCleanupReason: skipReason,
    });
    if (reason || !paseo || !expectedHeadSha) {
      if (automatic) throw new Error(reason ?? "无法核实清理条件");
      receipts.set(repo.projectId, skipped(reason ?? "无法核实清理条件"));
      continue;
    }
    const projectCwd =
      intent?.projectCwd ?? (await resolveProjectRepoRoot(repo.cwd, host.exec).catch(() => null));
    if (!projectCwd) {
      if (automatic) throw new Error("无法核实主仓库目录");
      receipts.set(repo.projectId, skipped("无法核实主仓库目录"));
      continue;
    }
    const branchInput = {
      projectCwd,
      branch: entry.branch,
      targetBranch: entry.targetBranch,
      expectedHeadSha,
      worktreeCwd: repo.cwd,
      exec: host.exec,
      signal: pollSignal ?? host.shutdownAbort.signal,
    };
    const branch = await checkMergedLocalBranch(branchInput);
    if (branch.localBranchCleanupReason && branch.localBranchCleanupReason !== "本地分支已不存在") {
      if (automatic) throw new Error(branch.localBranchCleanupReason);
      receipts.set(repo.projectId, skipped(branch.localBranchCleanupReason));
      continue;
    }
    const owner = await paseo.workspaces.ref(repo.workspaceId).refresh().catch(() => null);
    const ownerToken = owner?.metadata?.[FACTORY_WORKSPACE_OWNER_KEY];
    const meta = { projectCwd, ownershipToken: typeof ownerToken === "string" ? ownerToken : null };
    const prior = run.cleanupReceipts?.find((item) => item.workspaceId === repo.workspaceId);
    const missing = await lstat(repo.cwd).then(
      () => false,
      (error) => {
        if (error?.code === "ENOENT") return true;
        throw error;
      },
    );
    let preflight: FactoryCleanupReceipt;
    if (missing && prior?.directoryRemoved && prior.archivedAt) {
      preflight = prior;
    } else if (missing) {
      preflight = await host.worktreeCleanup.cleanupMissingFactory(
        paseo,
        {
          workspaceId: repo.workspaceId,
          cwd: repo.cwd,
          projectCwd,
          branch: entry.branch,
          expectedHeadSha,
          ownershipToken: meta.ownershipToken,
        },
        {
          runId: run.id,
          projectId: repo.projectId,
          previewReleased: () => host.deliveryPreviewReleased(run.id),
          assertOpen: assertIdle,
          externalMerge: { prUrl: entry.remote.prUrl, preflight: true },
        },
      );
    } else {
      preflight = await host.cleanupDeliveryRepo(run.id, repo, meta, paseo, expectedHeadSha, {
        prUrl: entry.remote.prUrl,
        preflight: true,
        assertIdle,
      });
    }
    if (preflight.status !== "completed") {
      const skipReason = preflight.reason ?? "无法核实工作树清理条件";
      if (automatic) throw new Error(skipReason);
      receipts.set(repo.projectId, skipped(skipReason));
      continue;
    }
    plans.push({ repo, meta, entry, branchInput, missing, prior, skipped });
  }

  if (settings.releasePreviewOnFinish && (automatic || !idleReason || !paseo)) {
    try {
      await host.releaseDeliveryPreview(run.id);
    } catch {
      if (automatic) throw new Error("无法释放 Preview");
      for (const plan of plans) receipts.set(plan.repo.projectId, plan.skipped("无法释放 Preview"));
      return { receipts };
    }
  }
  for (const { repo, meta, entry, branchInput, missing, prior, skipped } of plans) {
    assertIdle();
    const receipt = !settings.cleanupWorktreeOnFinish
      ? { ...skipped("未启用工作树清理"), directoryRemoved: missing }
      : missing && prior?.directoryRemoved && prior.archivedAt
        ? prior
        : missing
          ? await host.worktreeCleanup.cleanupMissingFactory(
              paseo!,
              {
                workspaceId: repo.workspaceId,
                cwd: repo.cwd,
                projectCwd: meta.projectCwd,
                branch: entry.branch,
                expectedHeadSha: branchInput.expectedHeadSha,
                ownershipToken: meta.ownershipToken,
              },
              {
                runId: run.id,
                projectId: repo.projectId,
                previewReleased: () => host.deliveryPreviewReleased(run.id),
                assertOpen: assertIdle,
                externalMerge: { prUrl: entry.remote.prUrl, preflight: false },
              },
            )
          : await host.cleanupDeliveryRepo(run.id, repo, meta, paseo!, branchInput.expectedHeadSha, {
              prUrl: entry.remote.prUrl,
              preflight: false,
              assertIdle,
            });
    receipts.set(repo.projectId, receipt);
    await host.recordCleanupReceipts(run.id, [
      {
        ...receipt,
        ...(prior?.localBranchDeleted ? { localBranchDeleted: true, localBranchRetained: false } : {}),
      },
    ]);
    if (automatic && settings.cleanupWorktreeOnFinish && receipt.status !== "completed") {
      throw new Error(receipt.reason ?? "工作树清理尚未确认");
    }
  }
  if (paseo && settings.cleanupWorktreeOnFinish && (automatic || plans.length === verified.length)) {
    await host.cleanupInvestigationWorkspaces(host.requireRun(run.id), paseo, true, true);
  }
  for (const { repo, branchInput, prior } of plans) {
    const receipt = receipts.get(repo.projectId)!;
    if (receipt.directoryRemoved && settings.deleteLocalBranchOnMergedCleanup) {
      assertIdle();
      const branch = prior?.localBranchDeleted
        ? { localBranchDeleted: true }
        : await checkMergedLocalBranch(branchInput, true);
      Object.assign(receipt, { localBranchCleanupReason: undefined }, branch);
      if (branch.localBranchDeleted || branch.localBranchRetained === false) {
        receipt.localBranchRetained = false;
      }
      await host.recordCleanupReceipts(run.id, [receipt]);
    } else {
      receipt.localBranchDeleted = false;
      receipt.localBranchCleanupReason = settings.deleteLocalBranchOnMergedCleanup
        ? receipt.reason ?? "工作树仍在"
        : "未启用本地分支清理";
    }
  }
  if (receipts.size) await host.recordCleanupReceipts(run.id, [...receipts.values()]);
  return { receipts };
}

export async function finishExternalMerge(
  host: PrSyncHost,
  current: FactoryRun,
  verified: VerifiedExternalPr[],
  paseo: PaseoApi | null | undefined,
  automatic: boolean,
  note?: string,
  pollSignal?: AbortSignal,
): Promise<FactoryRun> {
  const settings = await host.readSettings();
  const repos = getRunRepos(current);
  const nowIso = host.now();
  const anyDrifted = verified.some(
    ({ expectedHeadSha, remote }) =>
      !expectedHeadSha || remote.headSha?.toLowerCase() !== expectedHeadSha.toLowerCase(),
  );
  const baseSummary = anyDrifted
    ? "已人工确认外部合并（远端 HEAD 与工厂记录不一致，未经过工厂精确 SHA 复核）"
    : automatic
      ? "外部 PR 已合并，工厂已自动收尾"
      : "已人工确认外部合并";
  const summary = note ? `${baseSummary}：${note}` : baseSummary;
  let delivery: FactoryDelivery;
  if (isMultiRepoRun(current)) {
    const repoById = new Map(repos.map((repo) => [repo.projectId, repo]));
    const verifiedIds = new Set(verified.map((item) => item.projectId));
    const preservedSkipped = (current.delivery?.repos ?? []).filter(
      (repo) => repo.skipped && !verifiedIds.has(repo.projectId),
    );
    const deliveryRepos: FactoryRepoDelivery[] = verified.map((entry) => {
      const targetRepo = repoById.get(entry.projectId);
      const drifted = Boolean(
        entry.expectedHeadSha &&
          entry.remote.headSha &&
          entry.remote.headSha.toLowerCase() !== entry.expectedHeadSha.toLowerCase(),
      );
      return {
        projectId: entry.projectId,
        projectName: targetRepo?.projectName ?? entry.projectId,
        alias: targetRepo?.alias ?? entry.projectId,
        branch: entry.branch,
        targetBranch: entry.targetBranch,
        prUrl: entry.remote.prUrl,
        prPlatform: entry.platform,
        prNumber: entry.remote.prNumber,
        prState: "merged",
        prMergedBy: "external",
        prCheckedAt: nowIso,
        commitSha: entry.remote.headSha ?? null,
        ...(entry.remote.mergeCommitSha && GIT_FULL_SHA_RE.test(entry.remote.mergeCommitSha)
          ? { mergeCommitSha: entry.remote.mergeCommitSha }
          : {}),
        merged: true,
        remoteBranchDeleted: false,
        worktreeCleaned: false,
        summary: drifted
          ? `PR #${entry.remote.prNumber} 已人工确认外部合并（远端 HEAD 与工厂记录不一致，未经过工厂精确 SHA 复核）`
          : `PR #${entry.remote.prNumber} 已在外部合并`,
      };
    });
    delivery = {
      mode: "push-pr",
      targetBranch: null,
      prUrl: null,
      prPlatform: null,
      prNumber: null,
      prState: "merged",
      prMergedBy: "external",
      prCheckedAt: nowIso,
      commitSha: null,
      merged: true,
      remoteBranchDeleted: false,
      worktreeCleaned: false,
      repos: [...deliveryRepos, ...preservedSkipped],
      summary,
      at: nowIso,
    };
  } else {
    const entry = verified[0]!;
    delivery = {
      mode: "push-pr",
      targetBranch: entry.targetBranch,
      prUrl: entry.remote.prUrl,
      prPlatform: entry.platform,
      prNumber: entry.remote.prNumber,
      prState: "merged",
      prMergedBy: "external",
      prCheckedAt: nowIso,
      commitSha: entry.remote.headSha ?? null,
      ...(entry.remote.mergeCommitSha && GIT_FULL_SHA_RE.test(entry.remote.mergeCommitSha)
        ? { mergeCommitSha: entry.remote.mergeCommitSha }
        : {}),
      merged: true,
      remoteBranchDeleted: false,
      worktreeCleaned: false,
      summary,
      at: nowIso,
    };
  }

  const cleaned = await cleanupExternalMerge(host, current, verified, settings, paseo, automatic, pollSignal);
  const applyReceipt = (receipt: FactoryCleanupReceipt | undefined) => ({
    cleanup: receipt,
    worktreeCleaned: receipt?.directoryRemoved === true,
    workspaceArchived: Boolean(receipt?.archivedAt),
    previewReleased: host.deliveryPreviewReleased(current.id),
    localBranchDeleted: receipt?.localBranchDeleted,
    localBranchCleanupReason: receipt?.localBranchCleanupReason,
  });
  if (delivery.repos) {
    delivery.repos = delivery.repos.map((repo) =>
      repo.skipped
        ? repo
        : {
            ...repo,
            ...applyReceipt(cleaned.receipts.get(repo.projectId)),
          },
    );
    const active = delivery.repos.filter((repo) => !repo.skipped);
    delivery.worktreeCleaned = active.every((repo) => repo.worktreeCleaned);
    delivery.workspaceArchived = active.every((repo) => repo.workspaceArchived);
    delivery.previewReleased = host.deliveryPreviewReleased(current.id);
    if (active.length) delivery.localBranchDeleted = active.every((repo) => repo.localBranchDeleted);
  } else {
    Object.assign(delivery, applyReceipt(cleaned.receipts.get(current.projectId)));
  }
  host.assertOpen();
  const latest = host.requireRun(current.id);
  const done = completeDelivery(latest, latest.revision, delivery, host.now(), {
    allowBlockedAccept: true,
    allowExternalClosure: true,
  });
  done.archivedAt = automatic && settings.autoArchiveOnExternalFinalize ? host.now() : done.archivedAt;
  return host.commitRun(done);
}
