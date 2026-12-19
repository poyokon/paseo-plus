import type { FactoryCleanupTarget } from "../worktrees/service";
import {
  FactoryDeliverySchema,
  FactoryRunSchema,
  getRunRepos,
  isMultiRepoRun,
  type FactoryAcceptRunInput,
  type FactoryCleanupReceipt,
  type FactoryDelivery,
  type FactoryRemoteDeliveryIntent,
  type FactoryRepoDelivery,
  type FactoryRepoTarget,
  type FactoryRun,
  type FactorySettings,
} from "../../shared/factory";
import {
  assertConversationDelivery,
  canAutoMerge,
  canOpenPr,
  getVerificationBlockReason,
} from "./conversation-policy";
import {
  checkPrCiStatus,
  deliverRun,
  discardDelivery,
  hasRepoGitChanges,
  mergePrAndCleanup,
  openOrUpdatePr,
  preflightPrMerge,
  type DeliveryCommandRunner,
} from "./delivery";
import type { PaseoApi } from "./profiles";
import {
  completeDelivery,
  recordProgress,
  requeueForCiFailure,
} from "./state-machine";
import type { verifyFactoryWorkspace } from "./workspace-prep";
import { formatError } from "./runner-prompts";
import type {
  CriticalRemoteStep,
  RepoWorktreeMeta,
  WorktreeMeta,
} from "./runner-types";

export interface DeliveryHost {
  readonly closed: boolean;
  readonly runs: Map<string, FactoryRun>;
  readonly worktreeMeta: Map<string, WorktreeMeta>;
  readonly criticalRemoteSteps: Map<string, CriticalRemoteStep>;
  readonly ciPollIntervalMs: number;
  readonly ciPollMaxAttempts: number;
  readonly exec?: DeliveryCommandRunner;
  readonly now: () => string;
  readonly verifyWorkspace: typeof verifyFactoryWorkspace;
  readonly deliverImpl: typeof deliverRun;
  readonly discardImpl: typeof discardDelivery;
  readonly openOrUpdatePrImpl: typeof openOrUpdatePr;
  readonly checkPrCiStatusImpl: typeof checkPrCiStatus;
  readonly mergePrAndCleanupImpl: typeof mergePrAndCleanup;
  readonly preflightPrMergeImpl: typeof preflightPrMerge;
  assertOpen(): void;
  requireRun(runId: string): FactoryRun;
  readSettings(): Promise<FactorySettings>;
  currentTurnToken(runId: string): number;
  enqueue<T>(runId: string, fn: () => Promise<T>): Promise<T>;
  saveRuns(
    update: (snapshot: Map<string, FactoryRun>) => boolean,
    persistNotifications?: () => Promise<void>,
  ): Promise<void>;
  commitRun(next: FactoryRun): Promise<FactoryRun>;
  persistRun(next: FactoryRun, insert?: boolean): Promise<void>;
  publishRunChange(previous: FactoryRun | undefined, next: FactoryRun): Promise<FactoryRun>;
  pauseRemoteDelivery(run: FactoryRun, reason: string): FactoryRun;
  remoteDeliveryOptions(
    run: FactoryRun,
    projectId?: string,
  ): {
    remoteIntent: FactoryRemoteDeliveryIntent | undefined;
    recoverLegacyPr: boolean | undefined;
    onRemoteIntent: (intent: FactoryRemoteDeliveryIntent) => Promise<void>;
  };
  mergeIntent(
    runId: string,
    projectId: string,
    expectedHeadSha: string,
    prNumber: number | null,
  ): () => Promise<void>;
  applyOpenedPr(run: FactoryRun, pr: Awaited<ReturnType<typeof openOrUpdatePr>>, repoId?: string): FactoryRun;
  applyRemoteDeliveryReceipt(run: FactoryRun, receipt: FactoryDelivery, repoId?: string): FactoryRun;
  trackRemoteReceipt<T>(
    runId: string,
    execute: (confirm: (receipt: T) => Promise<void>) => Promise<T>,
    apply: (run: FactoryRun, receipt: T) => FactoryRun,
  ): Promise<T>;
  releaseDeliveryPreview(runId: string): Promise<void>;
  deliveryPreviewReleased(runId: string): boolean;
  worktreeCleanupFor(
    runId: string,
    projectId: string,
    paseo: PaseoApi,
    preparation?: boolean,
    externalMerge?: { prUrl: string; preflight: boolean; assertIdle: () => void },
    retainBranch?: boolean,
  ): (target: FactoryCleanupTarget) => Promise<FactoryCleanupReceipt>;
  cleanupInvestigationWorkspaces(
    run: FactoryRun,
    paseo: PaseoApi,
    enabled: boolean,
    bestEffort?: boolean,
  ): Promise<FactoryRun>;
  notifyLeadAgent(run: FactoryRun, message: string, paseo: PaseoApi): Promise<void>;
}

export function buildCrossRepoPrBody(
  baseBody: string | null | undefined,
  relatedPrs: ReadonlyArray<{ alias: string; projectName: string; prUrl: string }>,
): string | undefined {
  const trimmedBase = baseBody?.trim() ?? "";
  if (relatedPrs.length === 0) return trimmedBase || undefined;
  const links = relatedPrs.map((item) => `- [${item.alias}] ${item.projectName}: ${item.prUrl}`).join("\n");
  const section = `## 关联项目 PR\n${links}`;
  return trimmedBase ? `${trimmedBase}\n\n${section}` : section;
}

export function applyRepoMergeReceipt(
  run: FactoryRun,
  repoId: string,
  receipt: {
    prUrl?: string | null;
    prNumber?: number | null;
    prPlatform?: FactoryRepoTarget["prPlatform"];
    merged?: boolean;
    remoteBranchDeleted?: boolean;
    worktreeCleaned?: boolean;
    workspaceArchived?: boolean;
    previewReleased?: boolean;
    summary?: string;
  },
  nowIso: string,
): FactoryRun {
  const repo = run.repos.find((item) => item.projectId === repoId);
  const label = repo ? `[${repo.alias}] ${repo.projectName}` : repoId;
  const mergedFlag = Boolean(receipt.merged);
  const base = recordProgress(
    run,
    "host",
    mergedFlag && !repo?.merged ? "repo_pr_merged" : "repo_delivery_updated",
    receipt.summary?.trim() || `${label} 已完成合并并持久化交付回执`,
    nowIso,
  );
  const nextRepos = base.repos.map((item) => {
    if (item.projectId !== repoId) return item;
    return {
      ...item,
      prUrl: receipt.prUrl ?? item.prUrl,
      prNumber: receipt.prNumber ?? item.prNumber,
      prPlatform: receipt.prPlatform ?? item.prPlatform,
      merged: mergedFlag ? true : item.merged,
      remoteBranchDeleted:
        typeof receipt.remoteBranchDeleted === "boolean"
          ? receipt.remoteBranchDeleted
          : item.remoteBranchDeleted,
      worktreeCleaned:
        typeof receipt.worktreeCleaned === "boolean"
          ? receipt.worktreeCleaned
          : item.worktreeCleaned,
      workspaceArchived:
        typeof receipt.workspaceArchived === "boolean"
          ? receipt.workspaceArchived
          : item.workspaceArchived,
      previewReleased:
        typeof receipt.previewReleased === "boolean"
          ? receipt.previewReleased
          : item.previewReleased,
    };
  });
  return FactoryRunSchema.parse({
    ...base,
    repos: nextRepos,
  });
}

export async function recordCleanupReceipts(
  host: Pick<DeliveryHost, "saveRuns">,
  runId: string,
  receipts: FactoryCleanupReceipt[],
): Promise<void> {
  await host.saveRuns((snapshot) => {
    const run = snapshot.get(runId);
    if (!run) return false;
    const retained = (run.cleanupReceipts ?? []).filter(
      (item) => !receipts.some((receipt) => receipt.workspaceId === item.workspaceId),
    );
    snapshot.set(runId, { ...run, cleanupReceipts: [...retained, ...receipts] });
    return true;
  });
}

export async function cleanupDeliveryRepo(
  host: Pick<DeliveryHost, "assertOpen" | "discardImpl" | "worktreeCleanupFor" | "exec">,
  runId: string,
  repo: FactoryRepoTarget,
  meta: Partial<Pick<RepoWorktreeMeta, "projectCwd" | "ownershipToken">> | undefined,
  paseo: PaseoApi,
  expectedHeadSha?: string | null,
  externalMerge?: { prUrl: string; preflight: boolean; assertIdle: () => void },
  retainBranch = false,
): Promise<FactoryCleanupReceipt> {
  host.assertOpen();
  const skipped = (reason: string): FactoryCleanupReceipt => ({
    workspaceId: repo.workspaceId,
    status: "skipped",
    reason,
  });
  if (!repo.worktreeIsolated) return skipped("工作区为非隔离目录");
  try {
    const result = await host.discardImpl({
      workspaceId: repo.workspaceId,
      cwd: repo.cwd,
      projectCwd: meta?.projectCwd,
      branch: repo.branch,
      expectedHeadSha: expectedHeadSha ?? undefined,
      ownershipToken: meta?.ownershipToken,
      cleanup: host.worktreeCleanupFor(runId, repo.projectId, paseo, false, externalMerge, retainBranch),
      paseo,
      exec: host.exec,
    });
    return (
      result.receipt ??
      (result.cleaned
        ? { workspaceId: repo.workspaceId, status: "completed", directoryRemoved: true }
        : skipped(result.reason ?? "未确认工作树移除"))
    );
  } catch (error) {
    return skipped(formatError(error));
  }
}

export async function deliverMultiRepoRun(
  host: DeliveryHost,
  params: {
    run: FactoryRun;
    mode: FactoryAcceptRunInput["mode"];
    meta?: WorktreeMeta;
    targetBranch?: string;
    prTitle?: string;
    prBody?: string;
    note?: string;
    cleanupWorktree: boolean;
    paseo: PaseoApi;
  },
): Promise<FactoryDelivery> {
  const { run, mode, meta, cleanupWorktree, paseo } = params;
  const repos = getRunRepos(run).filter((repo) => repo.isGitRepo);
  const repoDeliveries: FactoryRepoDelivery[] = [];
  const openedLinks: Array<{ alias: string; projectName: string; prUrl: string }> = [];
  const unchanged: FactoryRepoTarget[] = [];

  for (const repo of repos) {
    host.assertOpen();
    if (repo.merged) {
      if (repo.prUrl) {
        openedLinks.push({ alias: repo.alias, projectName: repo.projectName, prUrl: repo.prUrl });
      }
      const savedReceipt = host.requireRun(run.id).delivery?.repos?.find((item) => item.projectId === repo.projectId);
      if (savedReceipt?.merged) {
        repoDeliveries.push(savedReceipt);
        continue;
      }
      repoDeliveries.push({
        projectId: repo.projectId,
        projectName: repo.projectName,
        alias: repo.alias,
        branch: repo.branch,
        targetBranch: repo.baseBranch ?? params.targetBranch ?? null,
        prUrl: repo.prUrl,
        prPlatform: repo.prPlatform,
        prNumber: repo.prNumber,
        commitSha: null,
        merged: repo.merged,
        remoteBranchDeleted: repo.remoteBranchDeleted,
        worktreeCleaned: repo.worktreeCleaned,
        workspaceArchived: repo.workspaceArchived,
        previewReleased: repo.previewReleased,
        summary: "已合并（跳过重复交付）",
      });
      continue;
    }
    const repoMeta = meta?.repos?.get(repo.projectId);
    const priorPrDelivery =
      run.delivery?.mode === "push-pr"
        ? run.delivery.repos?.find((item) => item.projectId === repo.projectId && !item.skipped)
        : undefined;
    const hasPr =
      mode === "push-pr" &&
      Boolean(
        repo.prUrl ||
          repo.prNumber ||
          repo.prPlatform ||
          priorPrDelivery ||
          run.remoteDelivery?.some((intent) => intent.projectId === repo.projectId),
      );
    const changed = hasPr || (await hasRepoGitChanges(repo.cwd, repo.baseSha, host.exec));
    if (!changed) {
      unchanged.push(repo);
      continue;
    }

    const synthRun = {
      ...(host.runs.get(run.id) ?? run),
      projectId: repo.projectId,
      workspaceId: repo.workspaceId,
      cwd: repo.cwd,
      branch: repo.branch,
      baseSha: repo.baseSha,
      worktreeIsolated: repo.worktreeIsolated,
      prUrl: repo.prUrl,
      prNumber: repo.prNumber,
      prPlatform: repo.prPlatform,
    };
    host.assertOpen();
    if (
      mode === "push-pr" &&
      run.legacyRemoteRecovery &&
      !run.remoteDelivery?.some((item) => item.projectId === repo.projectId)
    ) {
      await host.verifyWorkspace(paseo, repo, run.id, repoMeta?.ownershipToken);
    }
    const deliver = (onConfirmed?: (receipt: FactoryDelivery) => Promise<void>) =>
      host.deliverImpl({
        run: synthRun,
        mode,
        projectCwd: repoMeta?.projectCwd,
        targetBranch:
          params.targetBranch ??
          synthRun.remoteDelivery?.find((intent) => intent.projectId === repo.projectId)?.targetBranch ??
          (run.legacyRemoteRecovery ? priorPrDelivery?.targetBranch : repo.baseBranch) ??
          undefined,
        ...host.remoteDeliveryOptions(synthRun, repo.projectId),
        prTitle: params.prTitle,
        prBody: buildCrossRepoPrBody(params.prBody, openedLinks),
        note: params.note,
        cleanupWorktree: cleanupWorktree && repo.worktreeIsolated,
        ownershipToken: repoMeta?.ownershipToken,
        cleanup: host.worktreeCleanupFor(run.id, repo.projectId, paseo),
        paseo,
        exec: host.exec,
        now: host.now,
        onConfirmed,
        priorPrDelivery,
        onCleanup:
          mode === "push-pr"
            ? (execute) =>
                host.trackRemoteReceipt(run.id, execute, (latest, receipt) =>
                  host.applyRemoteDeliveryReceipt(latest, receipt, repo.projectId),
                )
            : undefined,
        assertOpen: () => host.assertOpen(),
        onReleasePreview: () => host.releaseDeliveryPreview(run.id),
      });
    const delivered =
      mode === "push-pr"
        ? await host.trackRemoteReceipt(run.id, deliver, (latest, receipt) =>
            host.applyRemoteDeliveryReceipt(latest, receipt, repo.projectId),
          )
        : await deliver();
    host.assertOpen();
    if (mode !== "push-pr" && delivered.cleanup) await recordCleanupReceipts(host, run.id, [delivered.cleanup]);
    if (mode !== "push-pr" && delivered.merged) {
      const latest = host.requireRun(run.id);
      await host.commitRun(applyRepoMergeReceipt(latest, repo.projectId, delivered, host.now()));
    }
    if (delivered.prUrl) {
      openedLinks.push({ alias: repo.alias, projectName: repo.projectName, prUrl: delivered.prUrl });
    }
    repoDeliveries.push({
      projectId: repo.projectId,
      projectName: repo.projectName,
      alias: repo.alias,
      branch: repo.branch,
      targetBranch: delivered.targetBranch,
      prUrl: delivered.prUrl,
      prPlatform: delivered.prPlatform,
      prNumber: delivered.prNumber,
      commitSha: delivered.commitSha,
      mergeCommitSha: delivered.mergeCommitSha,
      merged: delivered.merged,
      remoteBranchDeleted: delivered.remoteBranchDeleted,
      worktreeCleaned: delivered.worktreeCleaned,
      workspaceArchived: delivered.workspaceArchived,
      cleanup: delivered.cleanup,
      previewReleased: delivered.previewReleased,
      summary: delivered.summary,
    });
  }

  if (cleanupWorktree && repoDeliveries.every((receipt) => !receipt.merged)) {
    await host.releaseDeliveryPreview(run.id).catch(() => {});
  }
  for (const repo of unchanged) {
    const repoMeta = meta?.repos?.get(repo.projectId);
    const cleanup = cleanupWorktree
      ? await cleanupDeliveryRepo(host, run.id, repo, repoMeta, paseo, repo.baseSha)
      : {
          workspaceId: repo.workspaceId,
          status: "skipped" as const,
          reason: "未启用工作树清理",
          archivedAt: null,
        };
    await recordCleanupReceipts(host, run.id, [cleanup]);
    repoDeliveries.push({
      projectId: repo.projectId,
      projectName: repo.projectName,
      alias: repo.alias,
      branch: repo.branch,
      targetBranch: repo.baseBranch ?? params.targetBranch ?? null,
      prUrl: null,
      commitSha: repo.baseSha,
      skipped: true,
      worktreeCleaned: cleanup.status === "completed",
      workspaceArchived: Boolean(cleanup.archivedAt),
      previewReleased: host.deliveryPreviewReleased(run.id),
      cleanup,
      summary: cleanup.reason ? `无代码改动，已跳过交付（${cleanup.reason}）` : "无代码改动，已跳过交付",
    });
  }
  repoDeliveries.sort(
    (a, b) =>
      repos.findIndex((repo) => repo.projectId === a.projectId) -
      repos.findIndex((repo) => repo.projectId === b.projectId),
  );

  const activeDeliveries = repoDeliveries.filter((item) => !item.skipped);
  const primary = activeDeliveries[0] ?? repoDeliveries[0];
  const summaryParts = repoDeliveries.map((item) => `${item.alias}: ${item.summary}`);
  return FactoryDeliverySchema.parse({
    mode,
    targetBranch: primary?.targetBranch ?? null,
    prUrl: primary?.prUrl ?? null,
    prPlatform: primary?.prPlatform ?? null,
    prNumber: primary?.prNumber ?? null,
    commitSha: primary?.commitSha ?? null,
    mergeCommitSha: primary?.mergeCommitSha,
    merged: activeDeliveries.length > 0 && activeDeliveries.every((item) => Boolean(item.merged)),
    remoteBranchDeleted:
      activeDeliveries.length > 0 && activeDeliveries.every((item) => Boolean(item.remoteBranchDeleted)),
    worktreeCleaned: repoDeliveries.length > 0 && repoDeliveries.every((item) => item.worktreeCleaned),
    workspaceArchived: repoDeliveries.length > 0 && repoDeliveries.every((item) => Boolean(item.workspaceArchived)),
    previewReleased: repoDeliveries.every((item) => Boolean(item.previewReleased)),
    repos: repoDeliveries,
    summary: `多仓交付完成（${activeDeliveries.length}/${repoDeliveries.length} 仓有改动）：${summaryParts.join("；")}`,
    at: host.now(),
  });
}

export async function runAutopilotDeliveryIfEnabled(
  host: DeliveryHost,
  runId: string,
  paseo: PaseoApi,
): Promise<boolean> {
  const current = host.runs.get(runId);
  if (
    !current ||
    current.remoteActivity === "manual" ||
    !canOpenPr(current) ||
    current.executionKind !== "git-code" ||
    current.phase !== "review" ||
    current.status !== "ready" ||
    (current.review?.blockers.length ?? 0) > 0 ||
    current.review?.verdict !== "approved"
  ) {
    return false;
  }

  const token = host.currentTurnToken(runId);
  const isCurrent = () => !host.closed && host.currentTurnToken(runId) === token;
  const meta = host.worktreeMeta.get(runId);

  try {
    assertConversationDelivery(current, "push-pr");

    if (isMultiRepoRun(current)) {
      return await runMultiRepoAutopilotDelivery(host, runId, paseo, isCurrent, meta);
    }

    if (current.delivery?.merged && current.remoteDelivery?.length) {
      await host.enqueue(runId, async () => {
        const latest = host.requireRun(runId);
        if (!isCurrent() || latest.revision !== current.revision || !latest.delivery?.merged) return;
        await host.commitRun(
          latest.stopAt === "merge"
            ? completeDelivery(latest, latest.revision, latest.delivery, host.now())
            : {
                ...recordProgress(latest, "host", "pr_ready", latest.delivery.summary, host.now()),
                remoteActivity: undefined,
              },
        );
      });
      return false;
    }

    const openCheck = await host.enqueue(runId, async () => {
      if (!isCurrent()) return { acquired: false as const, blockReason: null };
      const latest = host.runs.get(runId);
      if (!latest || latest.phase !== "review" || latest.status !== "ready" || !canOpenPr(latest)) {
        return { acquired: false as const, blockReason: null };
      }
      assertConversationDelivery(latest, "push-pr");
      const blockReason = getVerificationBlockReason(latest);
      if (blockReason) {
        await host.commitRun(
          latest.remoteActivity
            ? host.pauseRemoteDelivery(latest, blockReason)
            : recordProgress(latest, "host", "autopilot_paused", blockReason, host.now()),
        );
        return { acquired: false as const, blockReason };
      }
      await host.commitRun({
        ...recordProgress(latest, "host", "pr_opening", "正在推送分支并创建 PR…", host.now()),
        remoteActivity: "automatic",
      });
      host.criticalRemoteSteps.set(runId, "pr_opening");
      return { acquired: true as const, blockReason: null };
    });
    if (!openCheck.acquired) {
      return false;
    }

    let pr: Awaited<ReturnType<typeof openOrUpdatePr>>;
    let latestBeforePr: FactoryRun;
    try {
      const snapshotBeforePr = host.runs.get(runId);
      if (!snapshotBeforePr || !isCurrent()) return false;
      latestBeforePr = snapshotBeforePr;

      pr = await host.trackRemoteReceipt(
        runId,
        () =>
          host.openOrUpdatePrImpl({
            run: latestBeforePr,
            prTitle: latestBeforePr.prTitle,
            projectCwd: meta?.projectCwd ?? null,
            targetBranch:
              latestBeforePr.remoteDelivery?.find((intent) => intent.projectId === latestBeforePr.projectId)
                ?.targetBranch ??
              latestBeforePr.baseBranch ??
              meta?.baseBranch ??
              null,
            ...host.remoteDeliveryOptions(latestBeforePr),
            priorPrDelivery: latestBeforePr.delivery ?? undefined,
            exec: host.exec,
            assertOpen: () => host.assertOpen(),
          }),
        (latest, receipt) => host.applyOpenedPr(latest, receipt),
      );
    } finally {
      if (host.criticalRemoteSteps.get(runId) === "pr_opening") {
        host.criticalRemoteSteps.delete(runId);
      }
    }
    if (!isCurrent()) return false;

    const latestAfterPr = host.runs.get(runId);
    const latestSettingsAfterPr = await host.readSettings();
    if (!latestAfterPr) return false;
    if (pr.merged) {
      return host.enqueue(runId, async () => {
        const latest = host.requireRun(runId);
        if (!isCurrent() || latest.status !== "ready" || !latest.delivery) return false;
        await host.commitRun(
          latest.stopAt === "merge"
            ? completeDelivery(latest, latest.revision, latest.delivery, host.now())
            : {
                ...recordProgress(latest, "host", "pr_ready", latest.delivery.summary, host.now()),
                remoteActivity: undefined,
              },
        );
        return false;
      });
    }
    if (latestAfterPr.stopAt === "pr" && !canAutoMerge(latestAfterPr, latestSettingsAfterPr.autoMergePr)) {
      await host.enqueue(runId, async () => {
        if (!isCurrent()) return null;
        const latest = host.runs.get(runId);
        if (!latest || latest.phase !== "review" || latest.status !== "ready") return null;
        return host.commitRun({
          ...recordProgress(
            latest,
            "host",
            "pr_ready",
            `PR 已创建，按策略（stopAt=pr）暂停等待人工确认（未校验远程 CI）${pr.prUrl ? `：${pr.prUrl}` : ""}`,
            host.now(),
          ),
          remoteActivity: undefined,
        });
      });
      return false;
    }

    await host.enqueue(runId, async () => {
      if (!isCurrent()) return;
      const latest = host.runs.get(runId);
      if (!latest || latest.phase !== "review" || latest.status !== "ready") return;
      await host.commitRun(recordProgress(latest, "host", "ci_waiting", "正在等待 PR CI 检查…", host.now()));
    });

    let ciStatus = await host.checkPrCiStatusImpl({
      platform: pr.platform,
      cwd: latestBeforePr.cwd,
      prNumber: pr.prNumber,
      branch: pr.branch,
      exec: host.exec,
    });
    let attempts = 1;
    while (ciStatus.state === "pending" && attempts < host.ciPollMaxAttempts && isCurrent()) {
      await new Promise((resolve) => setTimeout(resolve, host.ciPollIntervalMs));
      if (!isCurrent()) return false;
      ciStatus = await host.checkPrCiStatusImpl({
        platform: pr.platform,
        cwd: latestBeforePr.cwd,
        prNumber: pr.prNumber,
        branch: pr.branch,
        exec: host.exec,
      });
      attempts += 1;
    }
    if (!isCurrent()) return false;

    if (ciStatus.state === "failed") {
      const latestForCi = host.runs.get(runId);
      if (latestForCi && latestForCi.reworkRound < latestForCi.maxRework) {
        await host.enqueue(runId, async () => {
          if (!isCurrent()) return;
          const latest = host.runs.get(runId);
          if (!latest || latest.phase !== "review" || latest.status !== "ready") return;
          await host.commitRun({
            ...requeueForCiFailure(latest, ciStatus.summary, host.now()),
            remoteActivity: undefined,
          });
        });
        return true;
      }
      await host.enqueue(runId, async () => {
        const latest = host.runs.get(runId);
        if (!latest || latest.phase !== "review" || latest.status !== "ready") return;
        await host.commitRun({
          ...recordProgress(
            latest,
            "host",
            "ci_failed",
            `${ciStatus.summary}（已达自动返工上限，请人工处理）`,
            host.now(),
          ),
          status: "interrupted",
          lastError: ciStatus.summary,
        });
      });
      return false;
    }

    if (ciStatus.state === "pending") {
      await host.enqueue(runId, async () => {
        const latest = host.runs.get(runId);
        if (!latest || latest.phase !== "review" || latest.status !== "ready") return;
        await host.commitRun({
          ...recordProgress(latest, "host", "ci_timeout", "CI 等待超时，已停留在待合并状态", host.now()),
          status: "interrupted",
          lastError: "CI 等待超时，已停留在待合并状态",
        });
      });
      return false;
    }

    const latestReady = host.runs.get(runId);
    const mergeSettings = await host.readSettings();
    if (!latestReady || !canAutoMerge(latestReady, mergeSettings.autoMergePr)) {
      await host.enqueue(runId, async () => {
        if (!isCurrent()) return null;
        const latest = host.runs.get(runId);
        if (!latest || latest.phase !== "review" || latest.status !== "ready") return null;
        return host.commitRun({
          ...recordProgress(
            latest,
            "host",
            "pr_ready",
            `PR 已创建且远程 CI 检查通过，等待人工合并${pr.prUrl ? `：${pr.prUrl}` : ""}`,
            host.now(),
          ),
          remoteActivity: undefined,
        });
      });
      return false;
    }

    const mergeCheck = await host.enqueue(runId, async () => {
      if (!isCurrent()) return { acquired: false as const, blockReason: null, run: null };
      const latest = host.runs.get(runId);
      if (!latest || latest.phase !== "review" || latest.status !== "ready") {
        return { acquired: false as const, blockReason: null, run: null };
      }
      if (!canAutoMerge(latest, mergeSettings.autoMergePr)) {
        return { acquired: false as const, blockReason: null, run: null };
      }
      assertConversationDelivery(latest, "push-pr");
      const blockReason = getVerificationBlockReason(latest);
      if (blockReason) {
        await host.commitRun(
          latest.remoteActivity
            ? host.pauseRemoteDelivery(latest, blockReason)
            : recordProgress(latest, "host", "autopilot_paused", blockReason, host.now()),
        );
        return { acquired: false as const, blockReason, run: null };
      }
      const committed = await host.commitRun(
        recordProgress(latest, "host", "pr_merging", "正在核对 PR 的合并条件…", host.now()),
      );
      host.criticalRemoteSteps.set(runId, "pr_merging");
      return { acquired: true as const, blockReason: null, run: committed };
    });
    if (!mergeCheck.acquired || !mergeCheck.run) {
      return false;
    }

    let delivery: FactoryDelivery;
    let completed: FactoryRun | null;
    try {
      if (!isCurrent()) return false;
      delivery = await host.trackRemoteReceipt<FactoryDelivery>(
        runId,
        (onConfirmed) =>
          host.mergePrAndCleanupImpl({
            run: mergeCheck.run,
            platform: pr.platform,
            prNumber: pr.prNumber,
            prUrl: pr.prUrl,
            projectCwd: meta?.projectCwd ?? null,
            targetBranch: pr.targetBranch ?? mergeCheck.run!.baseBranch ?? meta?.baseBranch ?? null,
            onMergeIntent: host.mergeIntent(runId, current.projectId, pr.commitSha, pr.prNumber),
            expectedHeadSha: pr.commitSha,
            autoMergeEnabled: mergeSettings.autoMergePr,
            mergeMethod: mergeSettings.prMergeMethod,
            deleteRemoteBranch: mergeSettings.deleteRemoteBranchOnMerge,
            cleanupWorktree: mergeSettings.cleanupWorktreeOnFinish,
            releasePreview: mergeSettings.releasePreviewOnFinish,
            onReleasePreview: () => host.releaseDeliveryPreview(runId),
            ownershipToken: meta?.ownershipToken ?? null,
            cleanup: host.worktreeCleanupFor(runId, current.projectId, paseo),
            paseo,
            exec: host.exec,
            now: host.now,
            onConfirmed,
            onCleanup: (execute) =>
              host.trackRemoteReceipt(runId, execute, (latest, receipt) =>
                host.applyRemoteDeliveryReceipt(latest, receipt),
              ),
            assertOpen: () => host.assertOpen(),
          }),
        (latest, receipt) => host.applyRemoteDeliveryReceipt(latest, receipt),
      );
      if (!isCurrent()) return false;
      if (!delivery.merged) throw new Error("远端未确认 PR 合并");

      completed = await host.enqueue(runId, async () => {
        const latest = host.runs.get(runId);
        if (!latest || latest.phase !== "review" || latest.status !== "ready") return null;
        const next = completeDelivery(latest, latest.revision, delivery, host.now());
        await host.persistRun(next);
        const finalRun = await host.cleanupInvestigationWorkspaces(
          next,
          paseo,
          mergeSettings.cleanupWorktreeOnFinish,
        );
        return host.publishRunChange(latest, finalRun);
      });
    } finally {
      if (host.criticalRemoteSteps.get(runId) === "pr_merging") {
        host.criticalRemoteSteps.delete(runId);
      }
    }

    if (completed) {
      const reportLines = [
        `[软件工厂全自动交付完成] 「${completed.title}」已完成开发、验证与 PR 合并。`,
        ...(delivery.prUrl ? [`- PR：${delivery.prUrl}`] : []),
        `- 结果：${delivery.summary}`,
        ...(completed.stagingEnvName
          ? [
              `- 下一步：如需对外发布到 Staging（${completed.stagingEnvName}），请告诉我或调用 factory_deploy_staging(runId="${completed.id}")。`,
            ]
          : []),
      ];
      void host.notifyLeadAgent(completed, reportLines.join("\n"), paseo);
    }
    return false;
  } catch (error) {
    if (host.closed) return false;
    const detail = formatError(error);
    await host.enqueue(runId, async () => {
      const latest = host.runs.get(runId);
      if (!latest || latest.phase !== "review" || latest.status !== "ready") return;
      const paused = recordProgress(
        latest,
        "host",
        "autopilot_paused",
        `自动 PR/合并阶段暂停（已保留改动供人工处理）：${detail.slice(0, 240)}`,
        host.now(),
      );
      paused.status = "interrupted";
      paused.lastError = paused.repos.some((repo) => repo.merged)
        ? `部分仓库已合并，续跑仅处理其余仓库。 ${detail.slice(0, 240)}`
        : detail.slice(0, 240);
      await host.commitRun(paused);
    });
    return false;
  }
}

export async function finishReconciledMultiRepoDelivery(
  host: DeliveryHost,
  runId: string,
  isCurrent: () => boolean,
  mergedRepos: FactoryRepoTarget[],
  unchangedRepos: FactoryRepoTarget[],
): Promise<void> {
  const settings = await host.readSettings();
  await host.enqueue(runId, async () => {
    const latest = host.requireRun(runId);
    if (!isCurrent() || latest.phase !== "review" || latest.status !== "ready") return;
    const receipts = latest.delivery?.repos ?? [];
    const mergedReceipts = mergedRepos.map((repo) => receipts.find((item) => item.projectId === repo.projectId));
    if (!latest.delivery || !mergedReceipts.length || !mergedReceipts.every((receipt) => receipt?.merged)) {
      await host.commitRun(host.pauseRemoteDelivery(latest, "已合并仓库缺少交付回执，请核对后再续跑"));
      return;
    }
    const skipped = unchangedRepos.map(
      (repo): FactoryRepoDelivery =>
        receipts.find((item) => item.projectId === repo.projectId && item.skipped) ?? {
          projectId: repo.projectId,
          projectName: repo.projectName,
          alias: repo.alias,
          branch: repo.branch,
          targetBranch: repo.baseBranch ?? null,
          prUrl: null,
          commitSha: repo.baseSha,
          skipped: true,
          worktreeCleaned: repo.worktreeCleaned,
          workspaceArchived: repo.workspaceArchived,
          previewReleased: repo.previewReleased,
          summary: "无代码改动，已跳过 PR",
        },
    );
    const repos = [...mergedReceipts, ...skipped];
    const summary = `已对账：${mergedReceipts.length} 个关联项目 PR 已合并，${skipped.length} 个关联项目无改动，保留现场`;
    const delivery = FactoryDeliverySchema.parse({
      ...latest.delivery,
      repos,
      merged: true,
      summary,
      worktreeCleaned: repos.every((item) => item?.worktreeCleaned === true),
      workspaceArchived: repos.every((item) => item?.workspaceArchived === true),
      remoteBranchDeleted: mergedReceipts.every((item) => item?.remoteBranchDeleted === true),
      previewReleased: repos.every((item) => item?.previewReleased === true),
    });
    await host.commitRun(
      canAutoMerge(latest, settings.autoMergePr)
        ? completeDelivery(latest, latest.revision, delivery, host.now())
        : {
            ...recordProgress(latest, "host", "pr_ready", summary, host.now()),
            delivery,
            remoteActivity: undefined,
          },
    );
  });
}

export async function runMultiRepoAutopilotDelivery(
  host: DeliveryHost,
  runId: string,
  paseo: PaseoApi,
  isCurrent: () => boolean,
  meta: WorktreeMeta | undefined,
): Promise<boolean> {
  const latestBeforePr = host.runs.get(runId);
  if (!latestBeforePr || !canOpenPr(latestBeforePr)) return false;
  assertConversationDelivery(latestBeforePr, "push-pr");

  const allGitRepos = getRunRepos(latestBeforePr).filter((repo) => repo.isGitRepo);
  const alreadyMergedRepos: FactoryRepoTarget[] = [];
  const changedRepos: FactoryRepoTarget[] = [];
  const unchangedRepos: FactoryRepoTarget[] = [];

  for (const repo of allGitRepos) {
    if (repo.merged) {
      alreadyMergedRepos.push(repo);
      continue;
    }
    const changed =
      latestBeforePr.remoteDelivery?.some((item) => item.projectId === repo.projectId) ||
      (await hasRepoGitChanges(repo.cwd, repo.baseSha, host.exec));
    if (changed) changedRepos.push(repo);
    else unchangedRepos.push(repo);
  }

  if (changedRepos.length === 0) {
    if (alreadyMergedRepos.length > 0) {
      await finishReconciledMultiRepoDelivery(host, runId, isCurrent, alreadyMergedRepos, unchangedRepos);
      return false;
    }
    await host.enqueue(runId, async () => {
      if (!isCurrent()) return;
      const latest = host.runs.get(runId);
      if (!latest || latest.phase !== "review" || latest.status !== "ready") return;
      await host.commitRun({
        ...recordProgress(
          latest,
          "host",
          "autopilot_paused",
          "所有关联项目均无代码改动，已暂停自动 PR/合并",
          host.now(),
        ),
        remoteActivity: undefined,
      });
    });
    return false;
  }

  const changedRepoIds = changedRepos.map((repo) => repo.projectId);
  const openCheck = await host.enqueue(runId, async () => {
    if (!isCurrent()) return { acquired: false as const, blockReason: null };
    const latest = host.runs.get(runId);
    if (!latest || latest.phase !== "review" || latest.status !== "ready" || !canOpenPr(latest)) {
      return { acquired: false as const, blockReason: null };
    }
    assertConversationDelivery(latest, "push-pr");
    const blockReason = getVerificationBlockReason(latest, changedRepoIds);
    if (blockReason) {
      await host.commitRun(
        latest.remoteActivity
          ? host.pauseRemoteDelivery(latest, blockReason)
          : recordProgress(latest, "host", "autopilot_paused", blockReason, host.now()),
      );
      return { acquired: false as const, blockReason };
    }
    await host.commitRun({
      ...recordProgress(
        latest,
        "host",
        "pr_opening",
        `正在为 ${changedRepos.length} 个改动项目按序推送分支并创建 PR…`,
        host.now(),
      ),
      remoteActivity: "automatic",
    });
    host.criticalRemoteSteps.set(runId, "pr_opening");
    return { acquired: true as const, blockReason: null };
  });
  if (!openCheck.acquired) {
    return false;
  }

  const openedPrs: Array<{
    repo: FactoryRepoTarget;
    pr: Awaited<ReturnType<typeof openOrUpdatePr>>;
  }> = [];
  const openedLinks: Array<{ alias: string; projectName: string; prUrl: string }> = alreadyMergedRepos
    .filter((repo) => Boolean(repo.prUrl))
    .map((repo) => ({ alias: repo.alias, projectName: repo.projectName, prUrl: repo.prUrl! }));

  try {
    for (const repo of changedRepos) {
      if (!isCurrent()) return false;
      const repoMeta = meta?.repos?.get(repo.projectId);
      const synthRun = {
        ...latestBeforePr,
        projectId: repo.projectId,
        workspaceId: repo.workspaceId,
        cwd: repo.cwd,
        branch: repo.branch,
        baseSha: repo.baseSha,
        worktreeIsolated: repo.worktreeIsolated,
        prUrl: repo.prUrl,
        prNumber: repo.prNumber,
        prPlatform: repo.prPlatform,
        preview: repo.preview ?? latestBeforePr.preview,
      };
      const pr = await host.trackRemoteReceipt(
        runId,
        () =>
          host.openOrUpdatePrImpl({
            run: synthRun,
            prTitle: synthRun.prTitle,
            projectCwd: repoMeta?.projectCwd ?? null,
            targetBranch:
              synthRun.remoteDelivery?.find((intent) => intent.projectId === repo.projectId)?.targetBranch ??
              repo.baseBranch ??
              repoMeta?.baseBranch ??
              null,
            ...host.remoteDeliveryOptions(synthRun, repo.projectId),
            priorPrDelivery: latestBeforePr.delivery?.repos?.find((item) => item.projectId === repo.projectId),
            prBody: buildCrossRepoPrBody(undefined, openedLinks),
            exec: host.exec,
            assertOpen: () => host.assertOpen(),
          }),
        (latest, receipt) => host.applyOpenedPr(latest, receipt, repo.projectId),
      );
      if (!isCurrent()) return false;
      if (pr.merged) {
        alreadyMergedRepos.push(host.requireRun(runId).repos.find((item) => item.projectId === repo.projectId)!);
      } else {
        openedPrs.push({ repo, pr });
      }
      if (pr.prUrl) {
        openedLinks.push({ alias: repo.alias, projectName: repo.projectName, prUrl: pr.prUrl });
      }
    }
  } finally {
    if (host.criticalRemoteSteps.get(runId) === "pr_opening") {
      host.criticalRemoteSteps.delete(runId);
    }
  }
  if (!isCurrent()) return false;

  if (openedPrs.length === 0) {
    await finishReconciledMultiRepoDelivery(host, runId, isCurrent, alreadyMergedRepos, unchangedRepos);
    return false;
  }

  const latestAfterPr = host.runs.get(runId);
  const latestSettingsAfterPr = await host.readSettings();
  if (!latestAfterPr) return false;
  if (latestAfterPr.stopAt === "pr" && !canAutoMerge(latestAfterPr, latestSettingsAfterPr.autoMergePr)) {
    await host.enqueue(runId, async () => {
      if (!isCurrent()) return null;
      const latest = host.runs.get(runId);
      if (!latest || latest.phase !== "review" || latest.status !== "ready") return null;
      return host.commitRun({
        ...recordProgress(
          latest,
          "host",
          "pr_ready",
          `已确认 ${openedPrs.length} 个开放 PR、${alreadyMergedRepos.length} 个已合并 PR，按策略（stopAt=pr）暂停等待人工确认（未校验远程 CI）`,
          host.now(),
        ),
        remoteActivity: undefined,
      });
    });
    return false;
  }

  await host.enqueue(runId, async () => {
    if (!isCurrent()) return;
    const latest = host.runs.get(runId);
    if (!latest || latest.phase !== "review" || latest.status !== "ready") return;
    await host.commitRun(
      recordProgress(latest, "host", "ci_waiting", `正在等待 ${openedPrs.length} 个 PR 的 CI 检查…`, host.now()),
    );
  });

  const ciResults = new Map<string, Awaited<ReturnType<typeof checkPrCiStatus>>>();
  const pollAll = async () => {
    for (const { repo, pr } of openedPrs) {
      if (!isCurrent()) return;
      const prev = ciResults.get(repo.projectId);
      if (prev && prev.state === "passed") continue;
      const status = await host.checkPrCiStatusImpl({
        platform: pr.platform,
        cwd: repo.cwd,
        prNumber: pr.prNumber,
        branch: pr.branch,
        exec: host.exec,
      });
      ciResults.set(repo.projectId, status);
    }
  };

  await pollAll();
  let attempts = 1;
  while (
    [...ciResults.values()].some((res) => res.state === "pending") &&
    ![...ciResults.values()].some((res) => res.state === "failed") &&
    attempts < host.ciPollMaxAttempts &&
    isCurrent()
  ) {
    await new Promise((resolve) => setTimeout(resolve, host.ciPollIntervalMs));
    if (!isCurrent()) return false;
    await pollAll();
    attempts += 1;
  }
  if (!isCurrent()) return false;

  const failedEntry = openedPrs.find(({ repo }) => ciResults.get(repo.projectId)?.state === "failed");
  if (failedEntry) {
    const failedCi = ciResults.get(failedEntry.repo.projectId)!;
    const summary = `[${failedEntry.repo.projectName}] ${failedCi.summary}`;
    const latestForCi = host.runs.get(runId);
    const hasAlreadyMergedRepo = Boolean(latestForCi?.repos.some((repo) => repo.merged));
    if (latestForCi && !hasAlreadyMergedRepo && latestForCi.reworkRound < latestForCi.maxRework) {
      await host.enqueue(runId, async () => {
        if (!isCurrent()) return;
        const latest = host.runs.get(runId);
        if (!latest || latest.phase !== "review" || latest.status !== "ready") return;
        if (latest.repos.some((repo) => repo.merged)) return;
        await host.commitRun({
          ...requeueForCiFailure(latest, summary, host.now()),
          remoteActivity: undefined,
        });
      });
      return true;
    }
    await host.enqueue(runId, async () => {
      const latest = host.runs.get(runId);
      if (!latest || latest.phase !== "review" || latest.status !== "ready") return;
      const mergedGuard = latest.repos.some((repo) => repo.merged);
      await host.commitRun({
        ...recordProgress(
          latest,
          "host",
          "ci_failed",
          `${summary}（${mergedGuard ? "部分仓库已合并，禁止自动返工，请人工处理" : "已达自动返工上限，请人工处理"}）`,
          host.now(),
        ),
        status: "interrupted",
        lastError: summary,
      });
    });
    return false;
  }

  if ([...ciResults.values()].some((res) => res.state === "pending")) {
    await host.enqueue(runId, async () => {
      const latest = host.runs.get(runId);
      if (!latest || latest.phase !== "review" || latest.status !== "ready") return;
      await host.commitRun({
        ...recordProgress(latest, "host", "ci_timeout", "多仓 CI 等待超时，已停留在待合并状态", host.now()),
        status: "interrupted",
        lastError: "多仓 CI 等待超时，已停留在待合并状态",
      });
    });
    return false;
  }

  const latestReady = host.runs.get(runId);
  const mergeSettings = await host.readSettings();
  if (!latestReady || !canAutoMerge(latestReady, mergeSettings.autoMergePr)) {
    await host.enqueue(runId, async () => {
      if (!isCurrent()) return null;
      const latest = host.runs.get(runId);
      if (!latest || latest.phase !== "review" || latest.status !== "ready") return null;
      return host.commitRun({
        ...recordProgress(
          latest,
          "host",
          "pr_ready",
          `已创建 ${openedPrs.length} 个关联项目 PR 且远程 CI 检查全部通过，等待人工合并`,
          host.now(),
        ),
        remoteActivity: undefined,
      });
    });
    return false;
  }

  const mergeCheck = await host.enqueue(runId, async () => {
    if (!isCurrent()) return { acquired: false as const, run: null };
    const latest = host.runs.get(runId);
    if (!latest || latest.phase !== "review" || latest.status !== "ready") {
      return { acquired: false as const, run: null };
    }
    if (!canAutoMerge(latest, mergeSettings.autoMergePr)) {
      return { acquired: false as const, run: null };
    }
    assertConversationDelivery(latest, "push-pr");
    const blockReason = getVerificationBlockReason(latest, changedRepoIds);
    if (blockReason) {
      await host.commitRun(
        latest.remoteActivity
          ? host.pauseRemoteDelivery(latest, blockReason)
          : recordProgress(latest, "host", "autopilot_paused", blockReason, host.now()),
      );
      return { acquired: false as const, run: null };
    }
    const giteaPrs = openedPrs.filter(({ pr }) => pr.platform === "gitea");
    if (giteaPrs.length > 0) {
      const repoNames = giteaPrs.map(({ repo }) => repo.projectName).join("、");
      await host.commitRun({
        ...recordProgress(
          latest,
          "host",
          "autopilot_paused",
          `多仓 stopAt=merge 检测到 Gitea PR（${repoNames}），因 Gitea 无法锁定合并 SHA，已在任何自动合并与清理前整体停止，请人工处理`,
          host.now(),
        ),
        remoteActivity: undefined,
      });
      return { acquired: false as const, run: null };
    }
    const committed = await host.commitRun(
      recordProgress(latest, "host", "pr_merging", `正在核对 ${openedPrs.length} 个 PR 的合并条件…`, host.now()),
    );
    host.criticalRemoteSteps.set(runId, "pr_merging");
    return { acquired: true as const, run: committed };
  });
  if (!mergeCheck.acquired || !mergeCheck.run) {
    return false;
  }

  const repoDeliveries: FactoryRepoDelivery[] = [];
  const mergedHere = new Set<string>();
  let previewReleased = false;
  let delivery: FactoryDelivery;
  let completed: FactoryRun | null;
  const mergeRun = mergeCheck.run;
  const getMergedRepo = (projectId: string) =>
    host.runs.get(runId)?.repos.find((repo) => repo.projectId === projectId && repo.merged);
  const mergeInputForRepo = ({ repo, pr }: (typeof openedPrs)[number]): Parameters<typeof mergePrAndCleanup>[0] => {
    const repoMeta = meta?.repos?.get(repo.projectId);
    const synthRun = {
      ...(host.runs.get(runId) ?? mergeRun),
      stopAt: mergeRun.stopAt,
      workspaceId: repo.workspaceId,
      cwd: repo.cwd,
      branch: repo.branch,
      baseSha: repo.baseSha,
      worktreeIsolated: repo.worktreeIsolated,
      prUrl: pr.prUrl,
      prNumber: pr.prNumber,
      prPlatform: pr.platform,
    };
    return {
      run: synthRun,
      platform: pr.platform,
      prNumber: pr.prNumber,
      prUrl: pr.prUrl,
      projectCwd: repoMeta?.projectCwd ?? null,
      targetBranch: pr.targetBranch ?? repo.baseBranch ?? repoMeta?.baseBranch ?? null,
      onMergeIntent: host.mergeIntent(runId, repo.projectId, pr.commitSha, pr.prNumber),
      expectedHeadSha: pr.commitSha,
      autoMergeEnabled: mergeSettings.autoMergePr,
      mergeMethod: mergeSettings.prMergeMethod,
      deleteRemoteBranch: mergeSettings.deleteRemoteBranchOnMerge,
      cleanupWorktree: false,
      releasePreview: false,
      ownershipToken: repoMeta?.ownershipToken ?? null,
      paseo,
      exec: host.exec,
      now: host.now,
      assertOpen: () => host.assertOpen(),
    };
  };
  try {
    for (const entry of openedPrs) {
      if (!isCurrent()) return false;
      if (getMergedRepo(entry.repo.projectId)) continue;
      try {
        await host.preflightPrMergeImpl(mergeInputForRepo(entry));
      } catch (error) {
        throw new Error(`「${entry.repo.projectName}」合并预检未通过：${formatError(error)}`);
      }
    }

    for (const repo of alreadyMergedRepos) {
      const confirmed = host.requireRun(runId).delivery?.repos?.find((item) => item.projectId === repo.projectId);
      if (confirmed?.merged) {
        repoDeliveries.push(confirmed);
        continue;
      }
      repoDeliveries.push({
        projectId: repo.projectId,
        projectName: repo.projectName,
        alias: repo.alias,
        branch: repo.branch,
        targetBranch: repo.baseBranch ?? null,
        prUrl: repo.prUrl,
        prPlatform: repo.prPlatform,
        prNumber: repo.prNumber,
        commitSha: null,
        merged: true,
        remoteBranchDeleted: repo.remoteBranchDeleted,
        worktreeCleaned: repo.worktreeCleaned,
        workspaceArchived: repo.workspaceArchived,
        previewReleased: repo.previewReleased || previewReleased,
        summary: "已合并（复用持久化交付回执）",
      });
    }

    for (const { repo, pr } of openedPrs) {
      const liveRepo = getMergedRepo(repo.projectId);
      if (liveRepo) {
        repoDeliveries.push({
          projectId: liveRepo.projectId,
          projectName: liveRepo.projectName,
          alias: liveRepo.alias,
          branch: liveRepo.branch,
          targetBranch: liveRepo.baseBranch ?? null,
          prUrl: liveRepo.prUrl ?? pr.prUrl,
          prPlatform: liveRepo.prPlatform ?? pr.platform,
          prNumber: liveRepo.prNumber ?? pr.prNumber,
          commitSha: null,
          merged: true,
          remoteBranchDeleted: liveRepo.remoteBranchDeleted,
          worktreeCleaned: liveRepo.worktreeCleaned,
          workspaceArchived: liveRepo.workspaceArchived,
          previewReleased: liveRepo.previewReleased || previewReleased,
          summary: "已合并（跳过重复合并）",
        });
        continue;
      }
      if (!isCurrent()) return false;
      const mergedDelivery = await host.trackRemoteReceipt<FactoryDelivery>(
        runId,
        (onConfirmed) => host.mergePrAndCleanupImpl({ ...mergeInputForRepo({ repo, pr }), onConfirmed }),
        (latest, receipt) =>
          host.applyRemoteDeliveryReceipt(
            latest,
            {
              ...receipt,
              previewReleased: false,
              prUrl: receipt.prUrl ?? pr.prUrl,
              prNumber: receipt.prNumber ?? pr.prNumber,
              prPlatform: receipt.prPlatform ?? pr.platform,
            },
            repo.projectId,
          ),
      );
      if (!isCurrent()) return false;
      if (!mergedDelivery.merged) throw new Error(`「${repo.projectName}」远端未确认 PR 合并`);
      mergedHere.add(repo.projectId);
      if (mergedDelivery.remoteBranchDeleted || mergedDelivery.worktreeCleaned || mergedDelivery.workspaceArchived) {
        await host.enqueue(runId, async () => {
          const latest = host.requireRun(runId);
          await host.commitRun(
            host.applyRemoteDeliveryReceipt(latest, { ...mergedDelivery, previewReleased: false }, repo.projectId),
          );
        });
      }
      repoDeliveries.push({
        projectId: repo.projectId,
        projectName: repo.projectName,
        alias: repo.alias,
        branch: repo.branch,
        targetBranch: mergedDelivery.targetBranch,
        prUrl: mergedDelivery.prUrl,
        prPlatform: mergedDelivery.prPlatform,
        prNumber: mergedDelivery.prNumber,
        commitSha: mergedDelivery.commitSha,
        mergeCommitSha: mergedDelivery.mergeCommitSha,
        merged: mergedDelivery.merged,
        remoteBranchDeleted: mergedDelivery.remoteBranchDeleted,
        worktreeCleaned: mergedDelivery.worktreeCleaned,
        workspaceArchived: mergedDelivery.workspaceArchived,
        cleanup: mergedDelivery.cleanup,
        previewReleased,
        summary: mergedDelivery.summary,
      });
    }

    if (mergeSettings.releasePreviewOnFinish) {
      previewReleased = await host.releaseDeliveryPreview(runId).then(() => true, () => false);
      if (!isCurrent()) return false;
      if (previewReleased) {
        for (const receipt of repoDeliveries) receipt.previewReleased = true;
      }
    }

    if (mergeSettings.cleanupWorktreeOnFinish) {
      for (const receipt of repoDeliveries) {
        if (!mergedHere.has(receipt.projectId) || receipt.worktreeCleaned) continue;
        const repo = getRunRepos(mergeRun).find((item) => item.projectId === receipt.projectId);
        if (!repo || !receipt.commitSha) continue;
        receipt.cleanup = await cleanupDeliveryRepo(
          host,
          runId,
          repo,
          meta?.repos?.get(repo.projectId),
          paseo,
          receipt.commitSha,
        );
        receipt.worktreeCleaned = receipt.cleanup.status === "completed";
        receipt.workspaceArchived = Boolean(receipt.cleanup.archivedAt);
        if (receipt.cleanup.reason) receipt.summary += `（Worktree 收尾：${receipt.cleanup.reason}）`;
        await host.enqueue(runId, async () => {
          const latest = host.requireRun(runId);
          await host.commitRun(
            host.applyRemoteDeliveryReceipt(latest, { ...receipt, mode: "push-pr", at: host.now() }, repo.projectId),
          );
        });
      }
    }

    for (const repo of unchangedRepos) {
      const repoMeta = meta?.repos?.get(repo.projectId);
      const cleanup = mergeSettings.cleanupWorktreeOnFinish
        ? await cleanupDeliveryRepo(host, runId, repo, repoMeta, paseo, repo.baseSha)
        : {
            workspaceId: repo.workspaceId,
            status: "skipped" as const,
            reason: "未启用工作树清理",
            archivedAt: null,
          };
      await recordCleanupReceipts(host, runId, [cleanup]);
      repoDeliveries.push({
        projectId: repo.projectId,
        projectName: repo.projectName,
        alias: repo.alias,
        branch: repo.branch,
        targetBranch: repo.baseBranch ?? null,
        prUrl: null,
        commitSha: repo.baseSha,
        skipped: true,
        worktreeCleaned: cleanup.status === "completed",
        workspaceArchived: Boolean(cleanup.archivedAt),
        cleanup,
        previewReleased,
        summary: cleanup.reason ? `无代码改动，已跳过 PR（${cleanup.reason}）` : "无代码改动，已跳过 PR",
      });
    }

    const activeDeliveries = repoDeliveries.filter((item) => !item.skipped);
    const primary = activeDeliveries[0] ?? repoDeliveries[0];
    delivery = FactoryDeliverySchema.parse({
      mode: "push-pr",
      targetBranch: primary?.targetBranch ?? null,
      prUrl: primary?.prUrl ?? null,
      prPlatform: primary?.prPlatform ?? null,
      prNumber: primary?.prNumber ?? null,
      commitSha: primary?.commitSha ?? null,
      mergeCommitSha: primary?.mergeCommitSha,
      merged: activeDeliveries.length > 0 && activeDeliveries.every((item) => Boolean(item.merged)),
      remoteBranchDeleted:
        activeDeliveries.length > 0 && activeDeliveries.every((item) => Boolean(item.remoteBranchDeleted)),
      worktreeCleaned: repoDeliveries.every((item) => item.worktreeCleaned),
      workspaceArchived: repoDeliveries.every((item) => Boolean(item.workspaceArchived)),
      previewReleased,
      repos: repoDeliveries,
      summary: `已按序自动合并 ${activeDeliveries.length} 个关联项目 PR，工作树清理完成 ${repoDeliveries.filter((item) => item.worktreeCleaned).length}/${repoDeliveries.length}`,
      at: host.now(),
    });

    completed = await host.enqueue(runId, async () => {
      const latest = host.runs.get(runId);
      if (!latest || latest.phase !== "review" || latest.status !== "ready") return null;
      const next = completeDelivery(latest, latest.revision, delivery, host.now());
      await host.persistRun(next);
      const finalRun = await host.cleanupInvestigationWorkspaces(
        next,
        paseo,
        mergeSettings.cleanupWorktreeOnFinish,
      );
      return host.publishRunChange(latest, finalRun);
    });
  } finally {
    if (host.criticalRemoteSteps.get(runId) === "pr_merging") {
      host.criticalRemoteSteps.delete(runId);
    }
  }

  if (completed) {
    const activeDeliveries = repoDeliveries.filter((item) => !item.skipped);
    const prLines = activeDeliveries
      .filter((item) => item.prUrl)
      .map((item) => `- [${item.alias}] ${item.projectName} PR：${item.prUrl}`);
    const reportLines = [
      `[软件工厂全自动多仓交付完成] 「${completed.title}」已完成跨仓开发、验证与按序 PR 合并。`,
      ...prLines,
      `- 结果：${delivery.summary}`,
      ...(completed.stagingEnvName
        ? [
            `- 下一步：如需按序发布到 Staging（${completed.stagingEnvName}），请告诉我或调用 factory_deploy_staging(runId="${completed.id}")。`,
          ]
        : []),
    ];
    void host.notifyLeadAgent(completed, reportLines.join("\n"), paseo);
  }
  return false;
}
