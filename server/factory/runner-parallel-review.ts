import { randomUUID } from "node:crypto";
import {
  FACTORY_RUN_LABEL,
  FACTORY_SHARD_LABEL,
  FACTORY_SLOT_LABEL,
  getRunRepos,
  isMultiRepoRun,
  type FactoryCommitEvidence,
  type FactoryDiffStats,
  type FactoryDispatch,
  type FactoryDockerEnv,
  type FactoryRepoTarget,
  type FactoryReviewShard,
  type FactoryRun,
  type FactorySettings,
  type FactorySlot,
} from "../../shared/factory";
import { getCheckIssue, latestCheckRunsByCommand } from "../../shared/factory-evidence";
import { hasRepoGitChanges, type DeliveryCommandRunner } from "./delivery";
import { normalizeWhitespace, type HostChecksManager } from "./host-checks";
import { buildSlotAgentConfig, type PaseoAgentProfile, type PaseoApi } from "./profiles";
import { bounded, type DispatchPlan } from "./routing";
import {
  buildReviewShardPrompt,
  buildShardReminderPrompt,
  finishDispatch,
  formatError,
  isAgentBusy,
  matchesSlot,
  progressDetailForSlot,
} from "./runner-prompts";
import { normalizeCoveragePath } from "./scope";
import {
  cancelActiveReviewShards,
  failReviewShard,
  failRun,
  finalizeParallelReview,
  initParallelReviewShards,
  recordDiffStats,
  recordProgress,
  startReviewShard,
  type ReviewShardSpec,
} from "./state-machine";
import type {
  AgentBinding,
  AgentHandle,
  AgentSnapshot,
  ShardSubmissionTracker,
  TurnOutcome,
} from "./runner-types";

export interface ParallelReviewHost {
  readonly closed: boolean;
  readonly hostChecks: HostChecksManager;
  readonly agentBindings: Map<string, AgentBinding>;
  readonly invalidatedAgentIds: Set<string>;
  readonly reviewShardTrackers: Map<string, Map<string, ShardSubmissionTracker>>;
  readonly recoveredShardAgents: Map<string, { turnToken: number; agents: Map<string, AgentHandle> }>;
  readonly exec?: DeliveryCommandRunner;
  readonly now: () => string;
  requireRun(runId: string): FactoryRun;
  getRunDirect(runId: string): FactoryRun | undefined;
  enqueue<T>(runId: string, fn: () => Promise<T>): Promise<T>;
  drainRunQueue(runId: string): Promise<void>;
  commitRun(next: FactoryRun): Promise<FactoryRun>;
  currentTurnToken(runId: string): number;
  withExecutionId(prompt: string, executionId: string): string;
  resolveCheckCommand(
    run: FactoryRun,
    explicitCommand?: string,
    targetRepo?: FactoryRepoTarget,
  ): Promise<string | null>;
  runPreReviewCheck(input: { runId: string; repoId?: string; command: string }): Promise<void>;
  collectDiffStatsSafe(
    run: FactoryRun,
    observedFiles?: string[],
  ): Promise<{ aggregate: FactoryDiffStats | null; byRepo?: Record<string, FactoryDiffStats | null> }>;
  collectWorktreeFingerprints(run: FactoryRun): Promise<Record<string, string> | null>;
  collectCommitEvidence(run: FactoryRun, submittedSha?: string | null): Promise<FactoryCommitEvidence>;
  holdForRecovery(run: FactoryRun, reason: string): FactoryRun;
  registerRecoveryPeer(runId: string, agentId: string, revision: number): void;
  recheckRecoveryPeer(runId: string, agentId: string, revision: number): void;
  ensureSlotWorkspaces(
    run: FactoryRun,
    paseo: PaseoApi,
    isCurrent: () => boolean,
    turnOwners: Map<string, string>,
    preparation: Pick<FactorySettings, "workspaceLabel"> | null,
  ): Promise<FactoryRun | null>;
  awaitAgentTurn(
    run: FactoryRun,
    slot: FactorySlot,
    agent: AgentHandle,
    signal: AbortSignal,
    isCurrent: () => boolean,
    shardId?: string,
  ): Promise<TurnOutcome | null>;
  retireRunAgents(run: FactoryRun, candidateIds: Iterable<string> | null, paseo: PaseoApi): Promise<void>;
}

export type ParallelReviewParams = {
  run: FactoryRun;
  paseo: PaseoApi;
  settings: FactorySettings;
  profile: PaseoAgentProfile;
  decision: DispatchPlan;
  canonicalModel?: string;
  rawProfiles: PaseoAgentProfile[];
  detectedCommands: readonly string[];
  repoDetectedCommands?: ReadonlyMap<string, readonly string[]>;
  previewEnv: FactoryDockerEnv | null;
  stagingEnv: FactoryDockerEnv | null;
  turnToken: number;
  turnAbort: AbortController;
  turnOwners: Map<string, string>;
  isCurrent: () => boolean;
  recoveredShards?: Map<string, AgentHandle>;
};

export function shouldUseParallelReview(
  run: FactoryRun,
  settings: FactorySettings,
  decision: DispatchPlan,
): boolean {
  return (
    settings.reviewConcurrency > 1 &&
    !decision.advisory &&
    !run.evidenceOnly &&
    run.executionKind === "git-code" &&
    (run.plan?.items?.length ?? 0) >= 2
  );
}

function isFreshCheckForBuildRound(
  check: FactoryRun["checkRuns"][number],
  lastBuilderExecutionId: string | undefined,
  buildAtMs: number,
  currentShardExecutionIds: ReadonlySet<string>,
): boolean {
  if (check.executionId) {
    if (lastBuilderExecutionId && check.executionId === lastBuilderExecutionId) return true;
    return currentShardExecutionIds.has(check.executionId);
  }
  if (!Number.isFinite(buildAtMs)) return true;
  const checkAtMs = Date.parse(check.at);
  return Number.isFinite(checkAtMs) && checkAtMs >= buildAtMs;
}

function sameSortedFiles(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameSingleDiffStats(a: FactoryDiffStats | null, b: FactoryDiffStats | null): boolean {
  if (a === null || b === null) return a === b;
  if (
    a.fileCount !== b.fileCount ||
    a.insertions !== b.insertions ||
    a.deletions !== b.deletions ||
    a.files.length !== b.files.length
  ) {
    return false;
  }
  for (let i = 0; i < a.files.length; i += 1) {
    const fa = a.files[i]!;
    const fb = b.files[i]!;
    if (
      normalizeCoveragePath(fa.path) !== normalizeCoveragePath(fb.path) ||
      fa.status !== fb.status ||
      fa.insertions !== fb.insertions ||
      fa.deletions !== fb.deletions
    ) {
      return false;
    }
  }
  return true;
}

function sameDiffSnapshot(
  a: { aggregate: FactoryDiffStats | null; byRepo?: Record<string, FactoryDiffStats | null> },
  b: { aggregate: FactoryDiffStats | null; byRepo?: Record<string, FactoryDiffStats | null> },
): boolean {
  if (!sameSingleDiffStats(a.aggregate, b.aggregate)) return false;
  const keysA = Object.keys(a.byRepo ?? {});
  const keysB = Object.keys(b.byRepo ?? {});
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!sameSingleDiffStats(a.byRepo?.[key] ?? null, b.byRepo?.[key] ?? null)) return false;
  }
  return true;
}

export function areWorktreeFingerprintsMatching(
  run: FactoryRun,
  expected: Readonly<Record<string, string>> | undefined,
  actual: Readonly<Record<string, string>> | null,
): boolean {
  const gitRepos = getRunRepos(run).filter((repo) => repo.isGitRepo && !repo.merged);
  if (run.executionKind !== "git-code" || gitRepos.length === 0) return true;
  if (!expected || !actual) return false;
  if (Object.keys(expected).length !== gitRepos.length || Object.keys(actual).length !== gitRepos.length) {
    return false;
  }
  for (const repo of gitRepos) {
    const baseline = expected[repo.projectId];
    const current = actual[repo.projectId];
    if (!baseline || !current || baseline !== current) {
      return false;
    }
  }
  return true;
}

export function filterStaleFingerprintCheckRuns(
  run: FactoryRun,
  fingerprints: Readonly<Record<string, string>> | null,
): FactoryRun["checkRuns"] {
  if (run.executionKind !== "git-code") return run.checkRuns;
  const gitRepos = getRunRepos(run).filter((repo) => repo.isGitRepo && !repo.merged);
  if (gitRepos.length === 0) return run.checkRuns;
  const multiRepo = isMultiRepoRun(run);
  const gitRepoIds = new Set(gitRepos.map((repo) => repo.projectId));
  const primaryRepoId = gitRepos[0]!.projectId;
  const latest = new Map<string, number>();
  for (const [index, check] of run.checkRuns.entries()) {
    const key = JSON.stringify([check.repoId?.trim() ?? "", check.command.trim() || check.id]);
    const previous = latest.get(key);
    const currParsed = Date.parse(check.at);
    const currTs = Number.isFinite(currParsed) ? currParsed : 0;
    const prevParsed = previous === undefined ? 0 : Date.parse(run.checkRuns[previous]!.at);
    const prevTs = Number.isFinite(prevParsed) ? prevParsed : 0;
    if (previous === undefined || currTs >= prevTs) {
      latest.set(key, index);
    }
  }
  const rawLatest = [...latest.values()]
    .sort((a, b) => a - b)
    .map((index) => run.checkRuns[index]!);
  return rawLatest.filter((check) => {
    if (getCheckIssue(check) !== null) return true;
    const repoId = multiRepo ? check.repoId : primaryRepoId;
    if (!repoId || !gitRepoIds.has(repoId)) return true;
    const expectedFp = fingerprints?.[repoId];
    return Boolean(expectedFp && check.worktreeFingerprint === expectedFp);
  });
}

export function applyFingerprintCheckEvidenceGate(
  run: FactoryRun,
  fingerprints: Readonly<Record<string, string>> | null,
  diffByRepo?: Record<string, FactoryDiffStats | null>,
): FactoryRun {
  if (run.executionKind !== "git-code") return run;
  const gitRepos = getRunRepos(run).filter((repo) => repo.isGitRepo && !repo.merged);
  if (gitRepos.length === 0) return run;
  const allApproved =
    (run.reviewShards?.length ?? 0) > 0 &&
    (run.reviewShards ?? []).every((shard) => shard.verdict === "approved");
  if (!allApproved) return run;
  const multiRepo = isMultiRepoRun(run);
  const requiredRepos = !multiRepo
    ? gitRepos.slice(0, 1)
    : (() => {
        const changed = gitRepos.filter(
          (repo) => (diffByRepo?.[repo.projectId]?.fileCount ?? repo.diffStats?.fileCount ?? 0) > 0,
        );
        return changed.length > 0 ? changed : gitRepos.slice(0, 1);
      })();

  const next = structuredClone(run);
  next.checkRuns = filterStaleFingerprintCheckRuns(next, fingerprints);
  const latestChecks = latestCheckRunsByCommand(next.checkRuns);
  const missingNotes: string[] = [];
  for (const repo of requiredRepos) {
    const expectedFp = fingerprints?.[repo.projectId];
    const repoChecks = multiRepo
      ? latestChecks.filter((check) => check.repoId === repo.projectId)
      : latestChecks;
    const hasMatchedPass = Boolean(
      expectedFp &&
        repoChecks.some(
          (check) => getCheckIssue(check) === null && check.worktreeFingerprint === expectedFp,
        ),
    );
    if (!hasMatchedPass) {
      missingNotes.push(`仓库 ${repo.projectName} 缺少与当前工作树指纹匹配的验证证据`);
    }
  }
  if (missingNotes.length > 0 && next.reviewShards && next.reviewShards.length > 0) {
    const targetShard = next.reviewShards[0]!;
    for (const note of missingNotes) {
      if (!targetShard.unverified.includes(note)) {
        targetShard.unverified.push(note);
      }
    }
  }
  return next;
}

export function invalidateStaleParallelReviewShards(run: FactoryRun): FactoryRun {
  const next = structuredClone(run);
  delete next.reviewShards;
  delete next.reviewBaselineFingerprints;
  delete next.permissionWaitingAgentIds;
  next.checkRuns = [];
  for (const item of next.plan?.items ?? []) {
    if (item.state === "verified" || item.state === "reviewing" || item.state === "failed") {
      item.state = "ready";
    }
  }
  return next;
}

function sameCommitEvidence(a: FactoryCommitEvidence, b: FactoryCommitEvidence): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (a[key]?.headSha !== b[key]?.headSha) return false;
  }
  return true;
}

async function runPreReviewHostChecks(
  host: ParallelReviewHost,
  run: FactoryRun,
  diffByRepo: Record<string, FactoryDiffStats | null> | undefined,
  currentFingerprints: Readonly<Record<string, string>> | null,
  turnAbort: AbortController,
  isCurrent: () => boolean,
): Promise<FactoryRun> {
  const multiRepo = isMultiRepoRun(run);
  const gitRepos = getRunRepos(run).filter((repo) => repo.isGitRepo && !repo.merged);
  if (gitRepos.length === 0) return run;

  let requiredRepos: FactoryRepoTarget[];
  if (!multiRepo) {
    requiredRepos = gitRepos.slice(0, 1);
  } else {
    const changed: FactoryRepoTarget[] = [];
    for (const repo of gitRepos) {
      if (!isCurrent() || turnAbort.signal.aborted) return run;
      const diffCount = diffByRepo?.[repo.projectId]?.fileCount ?? repo.diffStats?.fileCount ?? 0;
      if (diffCount > 0 || (await hasRepoGitChanges(repo.cwd, repo.baseSha, host.exec).catch(() => false))) {
        changed.push(repo);
      }
    }
    requiredRepos = changed.length > 0 ? changed : gitRepos.slice(0, 1);
  }

  const lastBuilderDispatch = run.dispatches?.findLast(
    (entry) =>
      entry.slot === "builder" &&
      entry.requirementRevision === run.requirementRevision &&
      entry.reworkRound === run.reworkRound,
  );
  const buildAtMs = run.build?.at ? Date.parse(run.build.at) : Number.NaN;
  const currentShardExecIds = new Set(
    (run.reviewShards ?? [])
      .filter(
        (shard) =>
          shard.requirementRevision === run.requirementRevision &&
          shard.reworkRound === run.reworkRound,
      )
      .map((shard) => shard.executionId),
  );
  const latestChecks = latestCheckRunsByCommand(run.checkRuns);

  const repoPlans: Array<{ repo: FactoryRepoTarget; commands: string[] }> = [];
  for (const repo of requiredRepos) {
    const repoChecks = multiRepo
      ? latestChecks.filter((check) => check.repoId === repo.projectId)
      : latestChecks;
    const failingChecks = repoChecks.filter((check) => getCheckIssue(check) !== null);
    const repoFingerprint = currentFingerprints?.[repo.projectId] ?? null;
    const hasFreshPassingCheck = repoChecks.some(
      (check) =>
        getCheckIssue(check) === null &&
        Boolean(repoFingerprint && check.worktreeFingerprint === repoFingerprint) &&
        isFreshCheckForBuildRound(check, lastBuilderDispatch?.executionId, buildAtMs, currentShardExecIds),
    );
    if (failingChecks.length === 0 && hasFreshPassingCheck) continue;
    const stalePassingChecks = !hasFreshPassingCheck
      ? repoChecks.filter(
          (check) =>
            getCheckIssue(check) === null &&
            (!repoFingerprint || check.worktreeFingerprint !== repoFingerprint),
        )
      : [];
    const commands: string[] = [];
    const seen = new Set<string>();
    const addCommand = (cmd: string | null | undefined) => {
      const trimmed = cmd?.trim();
      if (!trimmed) return;
      const normalized = normalizeWhitespace(trimmed);
      if (seen.has(normalized)) return;
      seen.add(normalized);
      commands.push(trimmed);
    };
    for (const check of failingChecks) {
      addCommand(check.command);
    }
    for (const check of stalePassingChecks) {
      addCommand(check.command);
    }
    if (!hasFreshPassingCheck && stalePassingChecks.length === 0) {
      addCommand(await host.resolveCheckCommand(run, undefined, repo));
    }
    if (commands.length > 0) {
      repoPlans.push({ repo, commands });
    }
  }

  if (repoPlans.length > 0 && isCurrent() && !turnAbort.signal.aborted) {
    await Promise.all(
      repoPlans.map(async ({ repo, commands }) => {
        for (const command of commands) {
          if (!isCurrent() || turnAbort.signal.aborted) return;
          try {
            await host.runPreReviewCheck({
              runId: run.id,
              ...(multiRepo ? { repoId: repo.projectId } : {}),
              command,
            });
          } catch (error) {
            if (!isCurrent() || turnAbort.signal.aborted) return;
            throw error;
          }
        }
      }),
    );
  }

  return host.getRunDirect(run.id) ?? run;
}

export async function runParallelReview(
  host: ParallelReviewHost,
  params: ParallelReviewParams,
): Promise<void> {
  const {
    paseo,
    settings,
    profile,
    decision,
    canonicalModel,
    rawProfiles,
    detectedCommands,
    repoDetectedCommands,
    previewEnv,
    stagingEnv,
    turnToken,
    turnAbort,
    turnOwners,
    isCurrent,
    recoveredShards,
  } = params;
  const runId = params.run.id;
  let current = params.run;
  const isRecoveredEntry = Boolean(recoveredShards && recoveredShards.size > 0);
  const shardAgentIds = new Set<string>(
    (current.reviewShards ?? [])
      .map((shard) => shard.agentId)
      .filter((id): id is string => Boolean(id)),
  );
  const infraFailures: Array<{ shardId: string; itemIds: string[]; reason: string }> = [];
  const recoveryHolds: Array<{ shardId: string; agentId: string; reason: string }> = [];

  let shardTrackers = host.reviewShardTrackers.get(runId);
  if (!shardTrackers) {
    shardTrackers = new Map<string, ShardSubmissionTracker>();
    host.reviewShardTrackers.set(runId, shardTrackers);
  }

  try {
    if (isRecoveredEntry && current.recoveryPending) {
      current = await host.enqueue(runId, async () => {
        if (!isCurrent()) return host.requireRun(runId);
        const live = host.requireRun(runId);
        if (live.status !== "running" || !live.recoveryPending) return live;
        return host.commitRun({ ...live, recoveryPending: false });
      });
      if (!isCurrent() || turnAbort.signal.aborted) return;
    }

    const reuseCompleted = Boolean(
      !isRecoveredEntry &&
        current.reviewShards?.some(
          (shard) =>
            shard.requirementRevision === current.requirementRevision &&
            shard.reworkRound === current.reworkRound &&
            shard.received &&
            (shard.status === "approved" || shard.status === "rework"),
        ),
    );

    if (reuseCompleted) {
      const resumeFingerprints = await host.collectWorktreeFingerprints(current);
      if (!isCurrent() || turnAbort.signal.aborted) return;
      if (!areWorktreeFingerprintsMatching(current, current.reviewBaselineFingerprints, resumeFingerprints)) {
        const mutationError = "并行复核期间工作树文件或提交发生变更，已作废旧分片回执并阻断批准，请核对后重试";
        await host.enqueue(runId, async () => {
          if (!isCurrent()) return;
          const latest = host.requireRun(runId);
          if (latest.status !== "running") return;
          const invalidated = invalidateStaleParallelReviewShards(latest);
          const failed = failRun(invalidated, mutationError, host.now());
          failed.recoveryPending = false;
          failed.slotExecution = null;
          await host.commitRun(failed);
        });
        const afterFail = host.getRunDirect(runId);
        if (afterFail) await host.retireRunAgents(afterFail, shardAgentIds, paseo);
        return;
      }
    } else if (!isRecoveredEntry && current.reviewBaselineFingerprints !== undefined) {
      const resumeFingerprints = await host.collectWorktreeFingerprints(current);
      if (!isCurrent() || turnAbort.signal.aborted) return;
      if (!areWorktreeFingerprintsMatching(current, current.reviewBaselineFingerprints, resumeFingerprints)) {
        current = await host.enqueue(runId, async () => {
          if (!isCurrent()) return host.requireRun(runId);
          const latest = host.requireRun(runId);
          if (latest.status !== "running") return latest;
          const cleared = structuredClone(latest);
          cleared.checkRuns = [];
          delete cleared.reviewBaselineFingerprints;
          return host.commitRun(cleared);
        });
        if (!isCurrent() || turnAbort.signal.aborted) return;
      }
    }

    const initialObservedFiles: string[] = [];
    const initialDiff = await host.collectDiffStatsSafe(current, initialObservedFiles);
    const initialCommitEvidence = await host.collectCommitEvidence(current);
    if (!isCurrent() || turnAbort.signal.aborted) return;

    const baselineObservedFiles = initialObservedFiles.map(normalizeCoveragePath).sort();
    const baselineCommitEvidence = initialCommitEvidence;

    let preCheckFingerprints: Record<string, string> | null = null;
    if (!isRecoveredEntry) {
      preCheckFingerprints = await host.collectWorktreeFingerprints(current);
      if (!isCurrent() || turnAbort.signal.aborted) return;
      current = await runPreReviewHostChecks(
        host,
        current,
        initialDiff.byRepo,
        preCheckFingerprints,
        turnAbort,
        isCurrent,
      );
      if (!isCurrent() || turnAbort.signal.aborted) return;
    }

    let baselineFingerprints: Record<string, string> | null = null;
    if (!isRecoveredEntry && !reuseCompleted) {
      baselineFingerprints = await host.collectWorktreeFingerprints(current);
      if (!isCurrent() || turnAbort.signal.aborted) return;
      if (current.executionKind === "git-code" && !baselineFingerprints) {
        await host.enqueue(runId, async () => {
          if (!isCurrent()) return;
          const latest = host.requireRun(runId);
          if (latest.status !== "running") return;
          const failed = failRun(latest, "无法采集工作树内容指纹，已阻断并行复核", host.now());
          failed.recoveryPending = false;
          failed.slotExecution = null;
          await host.commitRun(failed);
        });
        return;
      }
      if (!areWorktreeFingerprintsMatching(current, preCheckFingerprints ?? undefined, baselineFingerprints)) {
        current = await host.enqueue(runId, async () => {
          if (!isCurrent()) return host.requireRun(runId);
          const latest = host.requireRun(runId);
          if (latest.status !== "running") return latest;
          const filtered = filterStaleFingerprintCheckRuns(latest, baselineFingerprints);
          if (filtered.length === latest.checkRuns.length) return latest;
          const cleaned = structuredClone(latest);
          cleaned.checkRuns = filtered;
          return host.commitRun(cleaned);
        });
        if (!isCurrent() || turnAbort.signal.aborted) return;
      }
    }

    const evidenceIndex =
      current.checkRuns.length || current.build?.proofs?.length
        ? (await bounded(() => host.hostChecks.reports.writeEvidenceIndex(current))) ?? null
        : null;
    if (!isCurrent() || turnAbort.signal.aborted) return;

    if (!isRecoveredEntry) {
      const planItems = current.plan?.items ?? [];
      const specs: ReviewShardSpec[] = planItems.map((item, index) => ({
        id: `shard-${index + 1}`,
        executionId: randomUUID(),
        itemIds: [item.id],
      }));

      current = await host.enqueue(runId, async () => {
        if (!isCurrent()) return host.requireRun(runId);
        let live = host.requireRun(runId);
        if (live.status !== "running" || live.activeSlot !== "reviewer") return live;
        live = await host.commitRun(
          recordProgress(live, "reviewer", "slot_started", progressDetailForSlot("reviewer", live.reworkRound), host.now()),
        );
        const alreadyAllDone =
          reuseCompleted &&
          (live.reviewShards ?? []).length > 0 &&
          (live.plan?.items ?? []).every((item) =>
            (live.reviewShards ?? []).some(
              (shard) =>
                shard.requirementRevision === live.requirementRevision &&
                shard.reworkRound === live.reworkRound &&
                shard.received &&
                (shard.status === "approved" || shard.status === "rework") &&
                shard.itemIds.includes(item.id),
            ),
          );
        if (alreadyAllDone) return live;
        const initialized = initParallelReviewShards(live, specs, host.now(), { reuseCompleted });
        if (!reuseCompleted && baselineFingerprints && Object.keys(baselineFingerprints).length > 0) {
          initialized.reviewBaselineFingerprints = baselineFingerprints;
        }
        return host.commitRun(initialized);
      });
      if (!isCurrent() || turnAbort.signal.aborted) return;
    }

    const activeShards = (current.reviewShards ?? []).filter(
      (shard) =>
        shard.requirementRevision === current.requirementRevision &&
        shard.reworkRound === current.reworkRound,
    );
    const runningEntries: Array<{ shard: FactoryReviewShard; agent: AgentHandle }> = [];
    if (recoveredShards) {
      for (const shard of activeShards) {
        const handle = recoveredShards.get(shard.id);
        if (handle) {
          runningEntries.push({ shard, agent: handle });
          shardAgentIds.add(handle.id);
        }
      }
    }
    const queue = activeShards.filter((shard) => shard.status === "queued");

    const recordShardInfraFailure = async (
      shard: FactoryReviewShard,
      reason: string,
      observed: AgentSnapshot | null,
    ) => {
      infraFailures.push({ shardId: shard.id, itemIds: [...shard.itemIds], reason });
      await host.enqueue(runId, async () => {
        if (!isCurrent()) return;
        const latest = host.getRunDirect(runId);
        if (!latest || latest.status !== "running") return;
        const failed = failReviewShard(latest, shard.id, reason, host.now());
        finishDispatch(failed, shard.executionId, observed, host.now());
        if (failed !== latest) {
          await host.commitRun(failed);
        }
      });
    };

    const awaitAndSettleShard = async (
      shard: FactoryReviewShard,
      agent: AgentHandle,
      tracker: ShardSubmissionTracker,
      recovered: boolean,
    ): Promise<void> => {
      let waitResult: TurnOutcome | null = null;
      const alreadyReceived =
        tracker.received ||
        Boolean(host.getRunDirect(runId)?.reviewShards?.find((entry) => entry.id === shard.id)?.received);
      if (alreadyReceived) {
        tracker.received = true;
        const snap = (await bounded(() => agent.refresh()))?.agent;
        if (!isCurrent() || turnAbort.signal.aborted) return;
        if (snap && !isAgentBusy(snap) && snap.status === "idle") {
          waitResult = { status: "idle", error: snap.lastError ?? null };
        }
      }

      if (waitResult === null) {
        const runForWait = host.getRunDirect(runId) ?? current;
        waitResult = await host.awaitAgentTurn(
          runForWait,
          "reviewer",
          agent,
          turnAbort.signal,
          isCurrent,
          shard.id,
        );
        await host.drainRunQueue(runId);
        if (!isCurrent() || waitResult === null) return;
      }

      if (!tracker.received && waitResult.status === "idle" && !waitResult.error) {
        const latestBeforeReminder = host.getRunDirect(runId);
        const liveShard = latestBeforeReminder?.reviewShards?.find((entry) => entry.id === shard.id);
        if (
          latestBeforeReminder?.status === "running" &&
          latestBeforeReminder.activeSlot === "reviewer" &&
          liveShard?.status === "running" &&
          !liveShard.received
        ) {
          const verified = await host.ensureSlotWorkspaces(
            latestBeforeReminder,
            paseo,
            isCurrent,
            turnOwners,
            null,
          );
          if (!verified || !isCurrent()) return;
          if (!tracker.received) {
            const refreshed = await agent.refresh();
            if (!isCurrent()) return;
            if (!tracker.received) {
              const live = host.getRunDirect(runId);
              if (
                !live ||
                live.status !== "running" ||
                live.activeSlot !== "reviewer" ||
                live.workspaceId !== verified.workspaceId ||
                !matchesSlot(refreshed?.agent, agent.id, live, "reviewer")
              ) {
                throw new Error(`分片 ${shard.id} 会话归属发生变化，已阻断提醒`);
              }
              await agent.send(host.withExecutionId(buildShardReminderPrompt(shard), shard.executionId), {
                activeTurnBehavior: "queue",
                messageId: randomUUID(),
              });
              waitResult = await host.awaitAgentTurn(
                live,
                "reviewer",
                agent,
                turnAbort.signal,
                isCurrent,
                shard.id,
              );
              await host.drainRunQueue(runId);
              if (!isCurrent() || waitResult === null) return;
            }
          }
        }
      }

      const finalSnapshot = (await bounded(() => agent.refresh()))?.agent;
      const latestRun = host.getRunDirect(runId) ?? current;
      const observed = finalSnapshot && matchesSlot(finalSnapshot, agent.id, latestRun, "reviewer")
        ? finalSnapshot
        : null;

      if (tracker.received) {
        const settledIdle =
          waitResult.status === "idle" &&
          !waitResult.error &&
          Boolean(observed) &&
          !isAgentBusy(observed!) &&
          observed!.status === "idle";
        if (!settledIdle) {
          recoveryHolds.push({
            shardId: shard.id,
            agentId: agent.id,
            reason: waitResult.error || `分片 ${shard.id} 已收到回执，仍需确认原会话结束`,
          });
          return;
        }
        await host.enqueue(runId, async () => {
          if (!isCurrent()) return;
          const live = host.getRunDirect(runId);
          if (!live || live.status !== "running") return;
          const updated = structuredClone(live);
          finishDispatch(updated, shard.executionId, observed, host.now(), recovered);
          await host.commitRun(updated);
        });
        return;
      }

      const failureReason =
        waitResult.status !== "idle" || waitResult.error
          ? waitResult.error || `分片 ${shard.id} 会话异常结束（${waitResult.status}）`
          : `分片 ${shard.id}（${shard.itemIds.join("、")}）未调用结构化工具 factory_submit_review`;
      await recordShardInfraFailure(shard, failureReason, observed);
    };

    const runQueuedShard = async (shard: FactoryReviewShard): Promise<void> => {
      if (!isCurrent() || turnAbort.signal.aborted || infraFailures.length > 0 || recoveryHolds.length > 0) return;
      const config = buildSlotAgentConfig(profile, "reviewer");
      const mustVerifyEffort =
        decision.effort !== (rawProfiles.find((p) => p.id === profile.id)?.thinkingOptionId ?? null);
      const agentId = randomUUID();
      let createdAgent: AgentHandle | null = null;
      try {
        const latestBeforeCreate = host.requireRun(runId);
        const created = await paseo.workspaces.ref(latestBeforeCreate.workspaceId).agents.create({
          agentId,
          background: true,
          config,
          title: `工厂｜独立复核·${shard.itemIds.join(",")}·${latestBeforeCreate.title}`.slice(0, 60),
          labels: {
            [FACTORY_RUN_LABEL]: latestBeforeCreate.id,
            [FACTORY_SLOT_LABEL]: "reviewer",
            [FACTORY_SHARD_LABEL]: shard.id,
          },
        });
        createdAgent = created;
        shardAgentIds.add(agentId);
        if (!isCurrent() || turnAbort.signal.aborted) {
          await host.retireRunAgents(host.requireRun(runId), [agentId], paseo);
          return;
        }
        if (created.id !== agentId || !matchesSlot(created.current(), agentId, latestBeforeCreate, "reviewer")) {
          throw new Error("新分片复核会话的工作区或工厂标签不匹配，已阻断派发");
        }
        let actual = created.current();
        if (mustVerifyEffort && (!actual?.model || !(actual.effectiveThinkingOptionId ?? actual.thinkingOptionId))) {
          actual = (await bounded(() => created.refresh()))?.agent ?? null;
          if (!isCurrent() || turnAbort.signal.aborted) {
            await host.retireRunAgents(host.requireRun(runId), [agentId], paseo);
            return;
          }
          if (!matchesSlot(actual, agentId, latestBeforeCreate, "reviewer")) {
            throw new Error("新分片复核回读未通过归属检查");
          }
        }
        const observedEffort = actual?.effectiveThinkingOptionId ?? actual?.thinkingOptionId;
        if (mustVerifyEffort && (!observedEffort || !actual?.model)) {
          throw new Error("无法核实分片复核调档结果，已阻断派发");
        }
        if (
          (actual?.provider && actual.provider !== profile.provider) ||
          (actual?.model && actual.model !== profile.model && actual.model !== canonicalModel) ||
          (observedEffort && decision.effort && observedEffort !== decision.effort) ||
          (actual?.currentModeId && config.modeId && actual.currentModeId !== config.modeId)
        ) {
          throw new Error("分片复核实际模型、档位或权限模式与请求不一致，已阻断派发");
        }

        const tracker: ShardSubmissionTracker = {
          shardId: shard.id,
          executionId: shard.executionId,
          agentId,
          turnToken,
          received: false,
        };

        const startedRun = await host.enqueue(runId, async () => {
          if (!isCurrent() || turnAbort.signal.aborted || infraFailures.length > 0 || recoveryHolds.length > 0) {
            return null;
          }
          const live = host.requireRun(runId);
          if (live.status !== "running" || live.activeSlot !== "reviewer") {
            return null;
          }
          const dispatch: FactoryDispatch = {
            ...decision,
            shardId: shard.id,
            itemIds: [...shard.itemIds],
            agentId,
            executionId: shard.executionId,
            startedAt: host.now(),
            observedModel: actual?.model ?? null,
            observedEffort: actual?.effectiveThinkingOptionId ?? actual?.thinkingOptionId ?? null,
          };
          const next = await host.commitRun(
            startReviewShard(
              live,
              { shardId: shard.id, executionId: shard.executionId, agentId, dispatch },
              host.now(),
            ),
          );
          shardTrackers!.set(shard.id, tracker);
          host.invalidatedAgentIds.delete(agentId);
          host.agentBindings.set(agentId, {
            runId,
            slot: "reviewer",
            turnToken,
            shardId: shard.id,
            executionId: shard.executionId,
          });
          return next;
        });

        if (!startedRun || !isCurrent() || turnAbort.signal.aborted) {
          host.agentBindings.delete(agentId);
          await host.retireRunAgents(host.requireRun(runId), [agentId], paseo);
          return;
        }

        const prompt = buildReviewShardPrompt(
          startedRun,
          shard,
          detectedCommands,
          previewEnv,
          stagingEnv,
          {
            repoDetectedCommands,
            readOnly: Boolean(decision.readOnly),
            observedFiles: initialObservedFiles,
            evidenceIndex,
          },
        );
        await created.send(host.withExecutionId(prompt, shard.executionId), {
          activeTurnBehavior: "queue",
          messageId: shard.executionId,
        });

        await awaitAndSettleShard(shard, created, tracker, false);
      } catch (error) {
        if (!isCurrent() || turnAbort.signal.aborted) {
          host.agentBindings.delete(agentId);
          if (createdAgent) {
            const latest = host.getRunDirect(runId);
            if (latest) await host.retireRunAgents(latest, [agentId], paseo);
          }
          return;
        }
        await recordShardInfraFailure(shard, formatError(error), null);
        host.agentBindings.delete(agentId);
        if (createdAgent) {
          const latest = host.getRunDirect(runId);
          if (latest) await host.retireRunAgents(latest, [agentId], paseo);
        }
      }
    };

    const runRecoveredShard = async (
      shard: FactoryReviewShard,
      agent: AgentHandle,
      tracker: ShardSubmissionTracker,
    ): Promise<void> => {
      try {
        await awaitAndSettleShard(shard, agent, tracker, true);
      } catch (error) {
        if (!isCurrent() || turnAbort.signal.aborted) return;
        await recordShardInfraFailure(shard, formatError(error), null);
      }
    };

    const maxConcurrency = Math.max(1, settings.reviewConcurrency);
    const inFlight = new Set<Promise<void>>();
    const launchTask = (task: Promise<void>) => {
      inFlight.add(task);
      void task.finally(() => {
        inFlight.delete(task);
      });
    };

    for (const entry of runningEntries) {
      const existingTracker = shardTrackers.get(entry.shard.id);
      const tracker: ShardSubmissionTracker = existingTracker ?? {
        shardId: entry.shard.id,
        executionId: entry.shard.executionId,
        agentId: entry.agent.id,
        turnToken,
        received: entry.shard.received,
      };
      shardTrackers.set(entry.shard.id, tracker);
      launchTask(runRecoveredShard(entry.shard, entry.agent, tracker));
    }

    while (queue.length > 0 || inFlight.size > 0) {
      while (
        queue.length > 0 &&
        inFlight.size < maxConcurrency &&
        isCurrent() &&
        !turnAbort.signal.aborted &&
        infraFailures.length === 0 &&
        recoveryHolds.length === 0
      ) {
        const nextShard = queue.shift()!;
        launchTask(runQueuedShard(nextShard));
      }
      if (inFlight.size === 0) break;
      await Promise.race(inFlight);
      if (!isCurrent() || turnAbort.signal.aborted) {
        await Promise.allSettled(inFlight);
        return;
      }
      if (infraFailures.length > 0 || recoveryHolds.length > 0) {
        await Promise.allSettled(inFlight);
        break;
      }
    }

    if (!isCurrent() || turnAbort.signal.aborted) return;

    if (recoveryHolds.length > 0) {
      const primaryHold = recoveryHolds[0]!;
      let heldRevision: number | null = null;
      await host.enqueue(runId, async () => {
        if (!isCurrent()) return;
        const latest = host.requireRun(runId);
        if (latest.status !== "running") return;
        const held = await host.commitRun(host.holdForRecovery(latest, primaryHold.reason));
        host.registerRecoveryPeer(runId, primaryHold.agentId, held.revision);
        heldRevision = held.revision;
      });
      if (heldRevision !== null && !host.closed) {
        const postSnap = (await bounded(() => paseo.agents.ref(primaryHold.agentId).refresh()))?.agent;
        if (
          postSnap &&
          postSnap.id === primaryHold.agentId &&
          !isAgentBusy(postSnap) &&
          (postSnap.status === "idle" || postSnap.status === "closed")
        ) {
          host.recheckRecoveryPeer(runId, primaryHold.agentId, heldRevision);
        }
      }
      return;
    }

    if (infraFailures.length > 0) {
      const failedIds = [...new Set(infraFailures.flatMap((entry) => entry.itemIds))];
      const summary = `并行复核分片异常（${failedIds.join("、")}）：${infraFailures[0]!.reason}`;
      await host.enqueue(runId, async () => {
        if (!isCurrent()) return;
        let latest = host.requireRun(runId);
        if (latest.status !== "running") return;
        latest = cancelActiveReviewShards(latest, summary, host.now());
        const failed = failRun(latest, summary, host.now());
        failed.recoveryPending = false;
        failed.slotExecution = null;
        await host.commitRun(failed);
      });
      const afterFail = host.getRunDirect(runId);
      if (afterFail) await host.retireRunAgents(afterFail, shardAgentIds, paseo);
      return;
    }

    const preFinalize = host.requireRun(runId);
    const finalObservedFiles: string[] = [];
    const finalDiff = await host.collectDiffStatsSafe(preFinalize, finalObservedFiles);
    const finalCommitEvidence = await host.collectCommitEvidence(preFinalize);
    const finalFingerprints = await host.collectWorktreeFingerprints(preFinalize);
    if (!isCurrent() || turnAbort.signal.aborted) return;

    const allApproved = (preFinalize.reviewShards ?? []).every((shard) => shard.verdict === "approved");
    const missingCompleteDiff =
      preFinalize.executionKind === "git-code" &&
      (!finalDiff.aggregate ||
        (finalDiff.byRepo &&
          preFinalize.repos.some((repo) => repo.isGitRepo && !repo.merged && !finalDiff.byRepo?.[repo.projectId])));
    if (allApproved && missingCompleteDiff) {
      await host.enqueue(runId, async () => {
        if (!isCurrent()) return;
        const latest = host.requireRun(runId);
        if (latest.status !== "running") return;
        const failed = failRun(latest, "未能核对完整差异，禁止批准", host.now());
        failed.recoveryPending = false;
        failed.slotExecution = null;
        await host.commitRun(failed);
      });
      const afterFail = host.getRunDirect(runId);
      if (afterFail) await host.retireRunAgents(afterFail, shardAgentIds, paseo);
      return;
    }

    const fingerprintsMatched = areWorktreeFingerprintsMatching(
      preFinalize,
      preFinalize.reviewBaselineFingerprints,
      finalFingerprints,
    );
    const sortedFinalFiles = finalObservedFiles.map(normalizeCoveragePath).sort();
    const filesMutated = !missingCompleteDiff && !sameSortedFiles(baselineObservedFiles, sortedFinalFiles);
    const statsMutated = !missingCompleteDiff && !sameDiffSnapshot(initialDiff, finalDiff);
    const commitsMutated = !sameCommitEvidence(baselineCommitEvidence, finalCommitEvidence);
    if (!fingerprintsMatched || filesMutated || statsMutated || commitsMutated) {
      const mutationError = "并行复核期间工作树文件或提交发生变更，已作废旧分片回执并阻断批准，请核对后重试";
      await host.enqueue(runId, async () => {
        if (!isCurrent()) return;
        const latest = host.requireRun(runId);
        if (latest.status !== "running") return;
        const invalidated = invalidateStaleParallelReviewShards(latest);
        const failed = failRun(invalidated, mutationError, host.now());
        failed.recoveryPending = false;
        failed.slotExecution = null;
        await host.commitRun(failed);
      });
      const afterFail = host.getRunDirect(runId);
      if (afterFail) await host.retireRunAgents(afterFail, shardAgentIds, paseo);
      return;
    }

    await host.enqueue(runId, async () => {
      if (!isCurrent()) return;
      const latest = host.requireRun(runId);
      if (latest.status !== "running" || latest.activeSlot !== "reviewer") return;
      const gated = applyFingerprintCheckEvidenceGate(latest, finalFingerprints, finalDiff.byRepo);
      let next = finalizeParallelReview(gated, host.now(), finalObservedFiles, finalCommitEvidence);
      if (finalDiff.aggregate) {
        next = recordDiffStats(next, finalDiff.aggregate, host.now(), finalDiff.byRepo);
      }
      next.recoveryPending = false;
      next.slotExecution = null;
      await host.commitRun(next);
    });

    const afterFinalize = host.getRunDirect(runId);
    if (afterFinalize) {
      await host.retireRunAgents(afterFinalize, shardAgentIds, paseo);
    }
  } finally {
    if (host.reviewShardTrackers.get(runId) === shardTrackers) {
      host.reviewShardTrackers.delete(runId);
    }
  }
}
