import { randomUUID } from "node:crypto";
import {
  FACTORY_RUN_LABEL,
  FACTORY_SHARD_LABEL,
  getRunRepos,
  type FactoryCommitEvidence,
  type FactoryControlRunInput,
  type FactoryDiffStats,
  type FactoryRepoTarget,
  type FactoryReviewShard,
  type FactoryRun,
  type FactorySlot,
} from "../../shared/factory";
import {
  inspectRecoveryWorktree,
  reconcileInterruptedGitRun,
  type DeliveryCommandRunner,
} from "./delivery";
import { finishDesignShards } from "./design";
import type { PaseoApi } from "./profiles";
import { isHostCheckpoint, isPendingPreview, nextAutoResume, waitingForBotRecovery } from "./recovery-policy";
import type { SlotToolCaller } from "./tools";
import {
  failRun,
  finalizeParallelReview,
  isServiceInterruptedRun,
  reconcileInterruptedPr,
  recordDiffStats,
  recordProgress,
  recordReconcileHold,
} from "./state-machine";
import {
  applyFingerprintCheckEvidenceGate,
  areWorktreeFingerprintsMatching,
  invalidateStaleParallelReviewShards,
} from "./runner-parallel-review";
import type { FactoryStore } from "./store";
import type { verifyFactoryWorkspace } from "./workspace-prep";
import {
  expectedToolForSlot,
  finishDispatch,
  formatError,
  isAgentBusy,
  matchesSlot,
} from "./runner-prompts";
import type {
  AgentBinding,
  AgentHandle,
  AgentSnapshot,
  RaceResult,
  ShardSubmissionTracker,
  SubmissionTracker,
  TurnOutcome,
  WorktreeMeta,
} from "./runner-types";

export interface RecoveryHost {
  readonly closed: boolean;
  readonly lastPaseo: PaseoApi | null;
  readonly serverPaseo?: PaseoApi;
  readonly runs: Map<string, FactoryRun>;
  readonly store: FactoryStore;
  readonly worktreeMeta: Map<string, WorktreeMeta>;
  readonly agentBindings: Map<string, AgentBinding>;
  readonly invalidatedAgentIds: Set<string>;
  readonly pendingSubmissions: Map<string, SubmissionTracker>;
  readonly reviewShardTrackers: Map<string, Map<string, ShardSubmissionTracker>>;
  readonly turnAborts: Map<string, AbortController>;
  readonly recoveredAgents: Map<string, AgentHandle>;
  readonly recoveredShardAgents: Map<string, { turnToken: number; agents: Map<string, AgentHandle> }>;
  readonly shutdownAbort: AbortController;
  readonly reconcileTimeoutMs: number;
  readonly turnTimeoutMs: number;
  readonly exec?: DeliveryCommandRunner;
  readonly now: () => string;
  readonly verifyWorkspace: typeof verifyFactoryWorkspace;
  readonly reconcileInterruptedRunImpl: typeof reconcileInterruptedGitRun;
  assertOpen(): void;
  withExecutionId(prompt: string, executionId: string): string;
  requireRun(runId: string): FactoryRun;
  enqueue<T>(runId: string, fn: () => Promise<T>): Promise<T>;
  commitRun(next: FactoryRun): Promise<FactoryRun>;
  persistRun(next: FactoryRun, insert?: boolean): Promise<void>;
  publishRunChange(previous: FactoryRun | undefined, next: FactoryRun): Promise<FactoryRun>;
  currentTurnToken(runId: string): number;
  allocateTurnToken(runId: string): number;
  invalidateRunAgents(run: FactoryRun): void;
  runAgentIds(run: FactoryRun): Set<string>;
  retireRunAgents(run: FactoryRun, candidateIds: Iterable<string> | null, paseo: PaseoApi): Promise<void>;
  collectDiffStatsSafe(
    run: FactoryRun,
    observedFiles?: string[],
  ): Promise<{ aggregate: FactoryDiffStats | null; byRepo?: Record<string, FactoryDiffStats | null> }>;
  collectWorktreeFingerprints(run: FactoryRun): Promise<Record<string, string> | null>;
  collectCommitEvidence(run: FactoryRun, submittedSha?: string | null): Promise<FactoryCommitEvidence>;
  raceWithAbort<T>(
    promise: Promise<T>,
    signal: AbortSignal,
    timeout?: { ms: number; message: string },
  ): Promise<RaceResult<T>>;
  awaitAgentTurn(
    run: FactoryRun,
    slot: FactorySlot,
    agent: AgentHandle,
    signal: AbortSignal,
    isCurrent: () => boolean,
    shardId?: string,
  ): Promise<TurnOutcome | null>;
}

class BusyPeerError extends Error {
  readonly agentId: string;

  constructor(id: string) {
    super(`原会话 ${id} 仍在运行或等待权限，且无法唯一关联本轮，请先检查原会话`);
    this.agentId = id;
  }
}

export function holdForRecovery(host: Pick<RecoveryHost, "now">, run: FactoryRun, reason: string): FactoryRun {
  const detail = `执行恢复暂缓：${reason}`;
  if (run.recoveryPending && run.status === "interrupted" && run.lastError === detail) return run;
  const now = host.now();
  const interrupted = run.status === "interrupted"
    ? run
    : recordProgress(run, "host", "run_interrupted", detail, now);
  return {
    ...recordProgress(interrupted, "host", "execution_recovery_held", detail, now),
    status: "interrupted",
    recoveryPending: true,
    lastError: detail,
  };
}

const inventories = new WeakMap<PaseoApi, Promise<Map<string, AgentSnapshot>>>();

export function recoveryInventory(paseo: PaseoApi): Promise<Map<string, AgentSnapshot>> {
  const current = inventories.get(paseo);
  if (current) return current;
  const request = new Promise<void>(resolve => setTimeout(resolve, 12)).then(() => {
    inventories.delete(paseo);
    return listRecoveryAgents(paseo);
  });
  inventories.set(paseo, request);
  return request;
}

async function listRecoveryAgents(paseo: PaseoApi) {
  const listedById = new Map<string, AgentSnapshot>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const listed = await paseo.agents.list({
      filter: { includeBackground: true, includeArchived: true },
      page: { limit: 100, cursor },
    });
    for (const { agent } of listed.entries) {
      listedById.set(agent.id, agent);
    }
    if (!listed.pageInfo.hasMore) break;
    cursor = listed.pageInfo.nextCursor ?? undefined;
    if (!cursor || cursors.has(cursor)) throw new Error("原岗位列表不完整，请检查任务会话");
    cursors.add(cursor);
  } while (cursor);

  return listedById;
}

export type InspectedRecoveryAgents = {
  active: AgentHandle | null;
  originalIdle: AgentHandle | null;
  completed: AgentSnapshot | null;
  activeShardHandles: Map<string, AgentHandle>;
  originalIdleShardHandles: Map<string, AgentHandle>;
  completedShards: Map<string, AgentSnapshot>;
};

export async function inspectRecoveryAgents(
  host: Pick<RecoveryHost, "runs">,
  run: FactoryRun,
  paseo: PaseoApi,
  repos: FactoryRepoTarget[],
  ownedExecution?: NonNullable<FactoryRun["slotExecution"]>,
  ownedShards?: readonly FactoryReviewShard[],
  botRecovery = false,
): Promise<InspectedRecoveryAgents> {
  const execution = run.slotExecution;
  const known = new Set(Object.values(run.slotAgentIds ?? {}).filter(Boolean));
  if (execution) known.add(execution.agentId);
  for (const shard of run.reviewShards ?? []) {
    if (shard.agentId) known.add(shard.agentId);
  }
  const shardByAgentId = new Map<string, FactoryReviewShard>();
  for (const shard of ownedShards ?? []) {
    if (shard.agentId) shardByAgentId.set(shard.agentId, shard);
  }
  const workspaces = new Set(repos.map((repo) => repo.workspaceId));
  const isolatedDirectories = new Set(repos.filter((repo) => repo.worktreeIsolated === true).map((repo) => repo.cwd));
  const listedById = await recoveryInventory(paseo);
  for (const agent of listedById.values()) {
    if (
      agent.labels?.[FACTORY_RUN_LABEL] === run.id ||
      workspaces.has(agent.workspaceId ?? "") ||
      isolatedDirectories.has(agent.cwd)
    ) {
      known.add(agent.id);
    }
  }
  let active: AgentHandle | null = null;
  let originalIdle: AgentHandle | null = null;
  let completed: AgentSnapshot | null = null;
  const activeShardHandles = new Map<string, AgentHandle>();
  const originalIdleShardHandles = new Map<string, AgentHandle>();
  const completedShards = new Map<string, AgentSnapshot>();
  for (const id of known) {
    const handle = paseo.agents.ref(id);
    let snapshot: AgentSnapshot | undefined;
    try {
      snapshot = (await handle.refresh())?.agent;
    } catch (error) {
      const listed = listedById.get(id);
      if (listed && listed.id === id && listed.archivedAt && !isAgentBusy(listed)) {
        snapshot = listed;
      } else {
        throw error;
      }
    }
    if (!snapshot || snapshot.id !== id) throw new Error(`无法读取原会话 ${id}，请检查原会话`);
    const ownedShard = shardByAgentId.get(id);
    const assertExecutionOwnership = (agent: AgentSnapshot) => {
      const claimedByOtherRun = [...host.runs.values()].some(
        (item) =>
          item.id !== run.id &&
          (item.slotExecution?.agentId === id ||
            Object.values(item.slotAgentIds ?? {}).includes(id) ||
            item.reviewShards?.some((shard) => shard.agentId === id)),
      );
      if (
        id === execution?.agentId &&
        (!matchesSlot(agent, id, run, execution.slot, true) ||
          agent.cwd !== run.cwd ||
          claimedByOtherRun)
      ) {
        throw new Error(`原会话 ${id} 的归属或岗位不匹配，请检查原会话`);
      }
      if (ownedShard) {
        const shardLabel = agent.labels?.[FACTORY_SHARD_LABEL];
        if (
          !matchesSlot(agent, id, run, "reviewer", true) ||
          agent.cwd !== run.cwd ||
          (shardLabel && shardLabel !== ownedShard.id) ||
          claimedByOtherRun
        ) {
          throw new Error(`原复核分片会话 ${id} 的归属或标签不匹配，请检查原会话`);
        }
      }
    };
    assertExecutionOwnership(snapshot);
    if (!snapshot.archivedAt) {
      let queue: Awaited<ReturnType<AgentHandle["queue"]["list"]>> | null = null;
      try {
        queue = await handle.queue.list();
      } catch (error) {
        const refreshed = await handle.refresh().then((res) => res?.agent, () => undefined);
        if (refreshed && refreshed.id === id && refreshed.archivedAt && !isAgentBusy(refreshed)) {
          snapshot = refreshed;
          assertExecutionOwnership(snapshot);
        } else {
          throw error;
        }
      }
      if (queue && queue.items.length > 0) {
        throw new Error(`原会话 ${id} 仍有排队消息，请先处理队列`);
      }
    }
    if (botRecovery && snapshot.pendingPermissions?.length) throw new Error("原岗位仍在等待权限，请先处理具体授权");
    if (isAgentBusy(snapshot)) {
      if (
        ownedShard &&
        (ownedShard.status === "running" || botRecovery) &&
        matchesSlot(snapshot, id, run, "reviewer")
      ) {
        activeShardHandles.set(ownedShard.id, handle);
      } else if (
        !active &&
        ownedExecution &&
        ownedExecution.agentId === id &&
        matchesSlot(snapshot, id, run, ownedExecution.slot)
      ) {
        active = handle;
      } else {
        throw new BusyPeerError(id);
      }
    } else if (!["idle", "closed", "error"].includes(snapshot.status)) {
      throw new Error(`原会话 ${id} 状态未知，请检查原会话`);
    } else {
      if (ownedShard) {
        completedShards.set(ownedShard.id, snapshot);
        if (snapshot.status === "idle" && !snapshot.archivedAt) {
          originalIdleShardHandles.set(ownedShard.id, handle);
        }
      }
      if (ownedExecution?.agentId === id) {
        completed = snapshot;
        if (snapshot.status === "idle" && !snapshot.archivedAt) originalIdle = handle;
      }
    }
  }
  return {
    active,
    originalIdle,
    completed,
    activeShardHandles,
    originalIdleShardHandles,
    completedShards,
  };
}

function isPlannerHandoff(run: FactoryRun): boolean {
  if (run.executionKind !== "git-code" || run.worktreeIsolated || run.phase !== "build" ||
      run.activeSlot !== "builder" || !run.plan || run.build || run.review || run.reworkRound !== 0 ||
      run.slotAgentIds?.builder || run.slotAgentIds?.reviewer) return false;
  const execution = run.slotExecution;
  if (execution) return execution.slot === "planner" && execution.received;
  return execution === null && run.events.some(event => event.kind === "plan_submitted" || event.kind === "plan_approved");
}

export async function inspectExecutionRecovery(
  host: Pick<RecoveryHost, "runs" | "verifyWorkspace" | "exec">,
  run: FactoryRun,
  paseo: PaseoApi,
  botRecovery = false,
): Promise<{
  active: AgentHandle | null;
  originalIdle: AgentHandle | null;
  completed: AgentSnapshot | null;
  activeShardHandles: Map<string, AgentHandle>;
  originalIdleShardHandles: Map<string, AgentHandle>;
  completedShards: Map<string, AgentSnapshot>;
  ownedShards: FactoryReviewShard[];
  dirty: boolean;
  checkpoint: boolean;
  unverifiedAdvance: boolean;
  evidenceDrift: boolean;
  receipt: boolean;
}> {
  const execution = run.slotExecution;
  const ownsExecution =
    execution &&
    execution.workspaceId === run.workspaceId &&
    run.slotAgentIds?.[execution.slot] === execution.agentId &&
    execution.requirementRevision === run.requirementRevision &&
    (execution.reworkRound === run.reworkRound ||
      (execution.received && execution.slot === "reviewer" && execution.reworkRound + 1 === run.reworkRound)) &&
    (execution.received || run.activeSlot === execution.slot);
  if (execution && !ownsExecution) {
    throw new Error("原岗位执行记录与当前任务轮次不匹配，请核对原会话");
  }
  const ownedShards = (run.reviewShards ?? []).filter(
    (shard) =>
      shard.requirementRevision === run.requirementRevision &&
      shard.reworkRound === run.reworkRound,
  );
  if (ownedShards.some((shard) => shard.workspaceId && shard.workspaceId !== run.workspaceId)) {
    throw new Error("原并行复核分片工作区与当前任务不匹配，请核对原会话");
  }
  if (ownedShards.some((shard) => shard.status === "running") && run.activeSlot !== "reviewer") {
    throw new Error("原并行复核分片与当前活动岗位不匹配，请核对原会话");
  }
  const repos = getRunRepos(run);
  if (
    !repos.some(
      (repo) =>
        repo.workspaceId === run.workspaceId &&
        repo.cwd === run.cwd &&
        repo.branch === run.branch &&
        repo.baseSha === run.baseSha,
    )
  ) {
    throw new Error("主工作区和仓库记录不一致，请核对任务工作区");
  }
  let dirty = false;
  let unverifiedAdvance = false;
  let evidenceDrift = false;
  for (const repo of repos) {
    if (
      repo.workspaceId === run.originWorkspaceId ||
      repo.merged ||
      (await host.verifyWorkspace(paseo, repo, run.id)) !== "owned"
    ) {
      throw new Error("无法确认原工作区归属，请核对任务、工作树和分支");
    }
  }
  const plannerHandoff = isPlannerHandoff(run);
  if (run.executionKind === "git-code" && run.phase !== "prepare" && !plannerHandoff &&
      repos.some(repo => repo.isGitRepo && !repo.worktreeIsolated)) {
    throw new Error("原任务工作树尚未核实，请检查工作区后继续");
  }

  const {
    active,
    originalIdle,
    completed,
    activeShardHandles,
    originalIdleShardHandles,
    completedShards,
  } = await inspectRecoveryAgents(
    host,
    run,
    paseo,
    repos,
    ownsExecution ? execution : undefined,
    ownedShards,
    botRecovery,
  );
  const checkpoint = isHostCheckpoint(run) && isServiceInterruptedRun(run);
  const builder = checkpoint && run.phase === "build" && run.activeSlot === "builder";
  const rework = builder && run.reworkRound > 0 && run.review?.verdict === "rework";
  const revised = builder && run.requirementRevision > 1 && !run.build &&
    run.events.some(event => event.kind === "requirement_changed" || event.kind === "changes_requested");
  for (const repo of repos.filter(item => item.worktreeIsolated || (plannerHandoff && !execution && item.isGitRepo))) {
    const gitState = await inspectRecoveryWorktree(repo.cwd, repo.baseSha, host.exec);
    if ((checkpoint || botRecovery) && run.phase !== "prepare") {
      const buildEvidence = run.build?.commitEvidence?.[repo.projectId];
      const evidence = run.phase === "review" || rework
        ? run.review?.commitEvidence?.[repo.projectId] ?? buildEvidence
        : buildEvidence;
      if (evidence && (evidence.requirementRevision !== run.requirementRevision ||
          evidence.headSha.toLowerCase() !== gitState.head.toLowerCase())) {
        evidenceDrift = true;
      }
      unverifiedAdvance ||= gitState.advanced && !evidence && (botRecovery || (!revised && !rework));
    } else {
      unverifiedAdvance ||= gitState.advanced;
    }
    dirty ||= gitState.dirty;
  }
  return {
    active,
    originalIdle,
    completed,
    activeShardHandles,
    originalIdleShardHandles,
    completedShards,
    ownedShards,
    dirty,
    checkpoint,
    unverifiedAdvance,
    evidenceDrift,
    receipt: Boolean(ownsExecution && execution.received),
  };
}

export function matchesRecoveryReceipt(run: FactoryRun, agentId: string, caller: SlotToolCaller, slot: FactorySlot) {
  if (!caller.executionId || caller.cwd !== run.cwd || caller.workspaceId !== run.workspaceId || slot !== run.activeSlot) {
    return false;
  }
  const waiting = waitingForBotRecovery(run);
  if (waiting && !waiting.workers.includes(agentId)) return false;
  const execution = run.slotExecution;
  if (execution && !execution.received && execution.agentId === agentId && execution.slot === slot &&
      execution.requirementRevision === run.requirementRevision && execution.reworkRound === run.reworkRound &&
      execution.workspaceId === caller.workspaceId && execution.id === caller.executionId) return true;
  return slot === "reviewer" && run.reviewShards?.some(shard =>
    (shard.status === "running" || waiting) && !shard.received && shard.agentId === agentId &&
    shard.requirementRevision === run.requirementRevision && shard.reworkRound === run.reworkRound &&
    shard.workspaceId === caller.workspaceId && shard.executionId === caller.executionId);
}

export function recoveredStatus(run: FactoryRun, receipt: boolean): FactoryRun["status"] {
  if (run.phase === "review") return "ready";
  if (receipt && run.phase === "prepare" && !run.activeSlot) return "needs_input";
  return "running";
}

export async function recoverExecution(
  host: RecoveryHost,
  run: FactoryRun,
  paseo: PaseoApi,
  control?: FactoryControlRunInput,
  incomingReceipt = false,
  onBusyPeer?: (agentId: string, revision: number) => void,
  botInspection?: Awaited<ReturnType<typeof inspectExecutionRecovery>>,
): Promise<FactoryRun> {
  try {
    const inspected = botInspection ? { aborted: false as const, value: botInspection } : await host.raceWithAbort(
      inspectExecutionRecovery(host, run, paseo),
      host.shutdownAbort.signal,
      {
        ms: host.reconcileTimeoutMs,
        message: "工作区或会话核对超时，请检查原会话后重试",
      },
    );
    host.assertOpen();
    if (inspected.aborted) return run;
    const {
      active,
      originalIdle,
      activeShardHandles,
      originalIdleShardHandles,
      completedShards,
      ownedShards,
      dirty,
      checkpoint,
      unverifiedAdvance,
      receipt,
    } = inspected.value;

    if (ownedShards.length > 0 && run.phase === "build" && run.activeSlot === "reviewer") {
      const reattached = new Map<string, AgentHandle>(activeShardHandles);
      if (incomingReceipt) {
        for (const [shardId, handle] of originalIdleShardHandles) {
          const shard = ownedShards.find((entry) => entry.id === shardId);
          if (shard && shard.status === "running" && !shard.received) {
            reattached.set(shardId, handle);
          }
        }
      }
      if (reattached.size > 0) {
        if (!isServiceInterruptedRun(run)) {
          throw new Error("原并行复核分片仍在运行或等待权限，请确认停写后继续");
        }
        const next = recordProgress(
          run,
          "host",
          "execution_reattached",
          `已接续 ${reattached.size} 个并行复核分片会话，等待本轮回执`,
          host.now(),
        );
        const deadAgentIds: string[] = [];
        for (const shard of next.reviewShards ?? []) {
          if (
            shard.requirementRevision === next.requirementRevision &&
            shard.reworkRound === next.reworkRound &&
            shard.status === "running" &&
            !shard.received &&
            !reattached.has(shard.id)
          ) {
            if (shard.agentId) {
              deadAgentIds.push(shard.agentId);
              host.invalidatedAgentIds.add(shard.agentId);
            }
            finishDispatch(next, shard.executionId, completedShards.get(shard.id) ?? null, next.updatedAt, true);
            shard.status = "queued";
            shard.agentId = null;
            shard.workspaceId = null;
            shard.executionId = randomUUID();
            shard.startedAt = null;
            for (const item of next.plan?.items ?? []) {
              if (shard.itemIds.includes(item.id) && item.state === "reviewing") {
                item.state = "ready";
              }
            }
          }
        }
        if (host.serverPaseo && host.serverPaseo !== paseo) {
          for (const [id, handle] of reattached) reattached.set(id, host.serverPaseo.agents.ref(handle.id));
        }
        const firstHandle = [...reattached.values()][0]!;
        next.status = "running";
        next.activeAgentId = firstHandle.id;
        next.recoveryPending = true;
        next.lastError = null;
        await host.commitRun(next);
        if (deadAgentIds.length > 0) {
          await host.retireRunAgents(next, deadAgentIds, paseo);
        }
        const turnToken = host.allocateTurnToken(run.id);
        const trackers = new Map<string, ShardSubmissionTracker>();
        for (const [shardId, handle] of reattached) {
          const shard = next.reviewShards?.find((entry) => entry.id === shardId);
          if (!shard) continue;
          trackers.set(shardId, {
            shardId,
            executionId: shard.executionId,
            agentId: handle.id,
            turnToken,
            received: shard.received,
          });
          host.invalidatedAgentIds.delete(handle.id);
          host.agentBindings.set(handle.id, {
            runId: run.id,
            slot: "reviewer",
            turnToken,
            shardId,
            executionId: shard.executionId,
          });
        }
        host.reviewShardTrackers.set(run.id, trackers);
        host.recoveredShardAgents.set(run.id, { turnToken, agents: reattached });
        return next;
      }

      const completedOwned = ownedShards.filter(
        (shard) => shard.received && (shard.status === "approved" || shard.status === "rework"),
      );
      const planItems = run.plan?.items ?? [];
      const allCovered =
        completedOwned.length === ownedShards.length &&
        planItems.every((item) => completedOwned.some((shard) => shard.itemIds.includes(item.id)));

      if (allCovered) {
        const observedFiles: string[] = [];
        const diff = await host.collectDiffStatsSafe(run, observedFiles);
        const commitEvidence = await host.collectCommitEvidence(run);
        const currentFingerprints = await host.collectWorktreeFingerprints(run);
        host.assertOpen();
        const allApproved = ownedShards.every((shard) => shard.verdict === "approved");
        if (
          allApproved &&
          run.executionKind === "git-code" &&
          (!diff.aggregate ||
            (diff.byRepo && run.repos.some((repo) => repo.isGitRepo && !repo.merged && !diff.byRepo?.[repo.projectId])))
        ) {
          throw new Error("未能核对完整差异，禁止批准");
        }
        if (!areWorktreeFingerprintsMatching(run, run.reviewBaselineFingerprints, currentFingerprints)) {
          const invalidated = invalidateStaleParallelReviewShards(run);
          for (const shard of ownedShards) {
            const snap = completedShards.get(shard.id) ?? null;
            finishDispatch(invalidated, shard.executionId, snap, invalidated.updatedAt, true);
          }
          const held = holdForRecovery(
            host,
            invalidated,
            "并行复核期间工作树文件或提交发生变更，已作废旧分片回执并阻断批准，请核对后重试",
          );
          host.invalidateRunAgents(run);
          await host.persistRun(held);
          await host.retireRunAgents(held, host.runAgentIds(run), paseo);
          return host.publishRunChange(run, held);
        }
        const runningBase: FactoryRun = applyFingerprintCheckEvidenceGate(
          { ...run, status: "running", activeSlot: "reviewer" },
          currentFingerprints,
          diff.byRepo,
        );
        let next = finalizeParallelReview(runningBase, host.now(), observedFiles, commitEvidence);
        finishDesignShards(next, runningBase, observedFiles);
        if (diff.aggregate) {
          next = recordDiffStats(next, diff.aggregate, host.now(), diff.byRepo);
        }
        for (const shard of ownedShards) {
          const snap = completedShards.get(shard.id) ?? null;
          finishDispatch(next, shard.executionId, snap, next.updatedAt, true);
        }
        next.recoveryPending = false;
        next.slotExecution = null;
        host.invalidateRunAgents(run);
        await host.persistRun(next);
        await host.retireRunAgents(next, host.runAgentIds(run), paseo);
        return host.publishRunChange(run, next);
      }

      if (!control) {
        throw new Error(
          `并行复核中断（已完成 ${completedOwned.length}/${ownedShards.length} 项），确认后可续跑剩余分片`,
        );
      }

      const isRetry = control.action === "retry";
      if (!isRetry && completedOwned.length > 0) {
        const currentFingerprints = await host.collectWorktreeFingerprints(run);
        host.assertOpen();
        if (!areWorktreeFingerprintsMatching(run, run.reviewBaselineFingerprints, currentFingerprints)) {
          const invalidated = invalidateStaleParallelReviewShards(run);
          for (const shard of ownedShards) {
            const snap = completedShards.get(shard.id) ?? null;
            finishDispatch(invalidated, shard.executionId, snap, invalidated.updatedAt, true);
          }
          const failed = failRun(
            invalidated,
            "并行复核期间工作树文件或提交发生变更，已作废旧分片回执并阻断批准，请核对后重试",
            host.now(),
          );
          failed.recoveryPending = false;
          failed.slotExecution = null;
          host.invalidateRunAgents(run);
          await host.persistRun(failed);
          await host.retireRunAgents(failed, host.runAgentIds(run), paseo);
          return host.publishRunChange(run, failed);
        }
      }
      const next = recordProgress(
        run,
        botInspection ? "host" : "user",
        "execution_resumed",
        isRetry ? "已核实原分片停写，重新执行并行复核" : "已核实原分片停写，续跑剩余复核分片",
        host.now(),
      );
      for (const shard of ownedShards) {
        const snap = completedShards.get(shard.id) ?? null;
        finishDispatch(next, shard.executionId, snap, next.updatedAt, true);
      }
      if (isRetry) {
        delete next.reviewShards;
        delete next.reviewBaselineFingerprints;
        for (const item of next.plan?.items ?? []) {
          if (item.state === "reviewing" || item.state === "failed" || item.state === "verified") {
            item.state = "ready";
          }
        }
      } else {
        next.reviewShards = completedOwned.map((shard) => structuredClone(shard));
        const completedItemIds = new Set(completedOwned.flatMap((shard) => shard.itemIds));
        for (const item of next.plan?.items ?? []) {
          if (!completedItemIds.has(item.id) && item.state === "reviewing") {
            item.state = "ready";
          }
        }
      }
      if (control.note?.trim()) (next.recoveryLimits ??= []).push(control.note.trim());
      next.lastError = null;
      next.status = "running";
      next.activeSlot = "reviewer";
      next.activeAgentId = null;
      next.recoveryPending = false;
      next.slotExecution = null;
      host.invalidateRunAgents(run);
      await host.persistRun(next);
      await host.retireRunAgents(next, host.runAgentIds(run), paseo);
      return host.publishRunChange(run, next);
    }

    const execution = run.slotExecution;
    const rescueReceipt = Boolean(
      !control && !incomingReceipt && isServiceInterruptedRun(run) && execution && !receipt &&
      !active && originalIdle && !inspected.value.completed?.lastError && !execution.rescueAttempts,
    );
    const original = active ?? (incomingReceipt || rescueReceipt ? originalIdle : null);
    if (
      original &&
      execution &&
      (isServiceInterruptedRun(run) || (incomingReceipt && botInspection) ||
        (receipt && ["ready", "needs_input"].includes(run.status)))
    ) {
      const next = recordProgress(
        run,
        "host",
        "execution_reattached",
        rescueReceipt ? "原岗位已空闲，准备请求补交一次本轮回执" : "已接续原岗位会话，等待本轮回执",
        host.now(),
      );
      const recovered = host.serverPaseo && host.serverPaseo !== paseo ? host.serverPaseo.agents.ref(original.id) : original;
      if (rescueReceipt) next.slotExecution = { ...execution, rescueAttempts: 1 };
      next.status = recoveredStatus(run, receipt);
      next.activeAgentId = receipt ? null : original.id;
      next.lastError = null;
      await host.commitRun(next);
      const turnToken = host.allocateTurnToken(run.id);
      host.pendingSubmissions.set(run.id, {
        slot: execution.slot,
        agentId: original.id,
        turnToken,
        expectedTool: expectedToolForSlot(execution.slot),
        executionId: execution.id,
        rescueReceipt,
        received: receipt,
      });
      host.invalidatedAgentIds.delete(original.id);
      host.agentBindings.set(original.id, { runId: run.id, slot: execution.slot, turnToken, executionId: execution.id });
      host.recoveredAgents.set(run.id, recovered);
      return next;
    }
    if (active || activeShardHandles.size) throw new Error("原岗位仍在运行或等待权限，请确认停写后继续");
    if (inspected.value.evidenceDrift && (!control?.preserveChanges || run.phase === "review")) {
      throw new Error("当前工作树与已记录的提交证据不符，请核对后继续");
    }
    const unconfirmedChanges = dirty || unverifiedAdvance;
    if (!execution && !control && !checkpoint) throw new Error("无法确认可续跑的宿主阶段，请核对后继续");
    if (
      !receipt &&
      (unconfirmedChanges || (run.phase === "build" && !run.worktreeIsolated && !isPlannerHandoff(run))) &&
      !control?.preserveChanges
    ) {
      throw new Error("原工作树已有改动，请选择「保留改动继续」沿用原需求");
    }
    if (!receipt && run.phase === "review" && (!isPendingPreview(run) || dirty || control?.preserveChanges)) throw new Error("请先核对复核和交付回执");
    if (!receipt && execution && !control) {
      throw new Error("原岗位已结束但未收到本轮回执，请确认现场后继续");
    }

    const next = recordProgress(
      run,
      control && !botInspection ? "user" : "host",
      control?.preserveChanges ? "execution_preserved" : "execution_resumed",
      control?.preserveChanges ? "保留原工作区改动并继续执行" : "已核实原岗位停写，继续当前阶段",
      host.now(),
    );
    if (checkpoint && !control) {
      next.autoResume = nextAutoResume(run);
      if (!next.autoResume) throw new Error("本轮已达到自动续跑上限，请核对后手动继续");
    }
    if (control?.note?.trim()) (next.recoveryLimits ??= []).push(control.note.trim());
    if (control?.preserveChanges) (next.recoveryLimits ??= []).push("核对并保留原工作区改动，仅完成剩余项，重跑受影响检查");
    next.lastError = null;
    next.status = recoveredStatus(run, receipt);
    next.activeAgentId = null;
    next.recoveryPending = false;
    if (execution && inspected.value.completed) {
      finishDispatch(next, execution.id, inspected.value.completed, next.updatedAt, true);
    }
    next.slotExecution = null;
    if (!receipt && (unconfirmedChanges || control?.preserveChanges)) {
      next.checkRuns = [];
      next.diffStats = null;
      next.preview = null;
      next.stagingDeployment = null;
      next.review =
        run.review?.verdict === "rework"
          ? { ...run.review, commitSha: null, commitEvidence: undefined }
          : null;
      next.repos = next.repos.map((repo) => ({
        ...repo,
        diffStats: null,
        preview: null,
        stagingDeployment: null,
      }));
      if (next.phase === "build") {
        next.activeSlot = "builder";
        next.build = null;
      }
    }
    host.invalidateRunAgents(run);
    await host.persistRun(next);
    await host.retireRunAgents(next, host.runAgentIds(run), paseo);
    return host.publishRunChange(run, next);
  } catch (error) {
    host.assertOpen();
    const held = await host.commitRun(holdForRecovery(host, run, formatError(error)));
    if (error instanceof BusyPeerError && !control && !incomingReceipt) {
      const hasCurrentRoundShards = Boolean(
        run.reviewShards?.some(
          (shard) =>
            shard.requirementRevision === run.requirementRevision &&
            shard.reworkRound === run.reworkRound,
        ),
      );
      const isRunningOwnedShard = Boolean(
        run.reviewShards?.some(
          (shard) =>
            shard.requirementRevision === run.requirementRevision &&
            shard.reworkRound === run.reworkRound &&
            shard.status === "running" &&
            shard.agentId === error.agentId,
        ),
      );
      if (
        isHostCheckpoint(run) ||
        (run.slotExecution && error.agentId !== run.slotExecution.agentId) ||
        (hasCurrentRoundShards && !isRunningOwnedShard)
      ) {
        onBusyPeer?.(error.agentId, held.revision);
      }
    }
    return held;
  }
}

export const MAX_BUSY_WINDOWS = 12;

export async function waitForRecoveredExecution(
  host: RecoveryHost,
  run: FactoryRun,
  agent: AgentHandle,
): Promise<boolean> {
  const tracker = host.pendingSubmissions.get(run.id)!;
  const isCurrent = () => !host.closed && host.currentTurnToken(run.id) === tracker.turnToken;
  const controller = new AbortController();
  host.turnAborts.set(run.id, controller);
  const budget = AbortSignal.timeout(Math.min(2_147_483_647, (MAX_BUSY_WINDOWS + 1) * (host.turnTimeoutMs + 1000)));
  const deadline = AbortSignal.any([controller.signal, budget]);
  try {
    let result: TurnOutcome | null;
    try {
      if (tracker.rescueReceipt && !tracker.received && tracker.executionId) {
        const checked = await host.raceWithAbort(
          inspectExecutionRecovery(host, run, host.lastPaseo!),
          deadline,
          { ms: host.reconcileTimeoutMs, message: "补交回执前核对原会话超时" },
        );
        if (!isCurrent() || controller.signal.aborted) return false;
        if (!tracker.received) {
          if (checked.aborted || checked.value.originalIdle?.id !== agent.id ||
              checked.value.completed?.lastError || checked.value.active ||
              host.requireRun(run.id).slotExecution?.id !== tracker.executionId) {
            throw new Error("补交回执前原岗位状态已变化，请核对原会话");
          }
          const prompt = host.withExecutionId(
            `服务重启后未收到本轮回执。请保留已写代码，不重复执行工作，仅调用 ${tracker.expectedTool} 补交本轮结果。`,
            tracker.executionId,
          );
          const sent = await host.raceWithAbort(
            agent.send(prompt, { activeTurnBehavior: "queue", messageId: randomUUID() }),
            deadline,
            { ms: host.reconcileTimeoutMs, message: "请求补交回执超时，请核对原会话" },
          );
          if (sent.aborted) throw new Error("请求补交回执已中止");
        }
      }
      const wait = await host.raceWithAbort(
        host.awaitAgentTurn(run, tracker.slot, agent, deadline, isCurrent),
        deadline,
      );
      result = wait.aborted
        ? { status: "error", timedOut: true, error: "恢复等待达到总时限，请检查原岗位进度和待处理权限" }
        : wait.value;
    } catch (error) {
      result = { status: "error", error: formatError(error) };
    }
    if (!isCurrent()) return false;
    return await host.enqueue(run.id, async () => {
      if (!isCurrent()) return false;
      const latest = host.requireRun(run.id);
      if (controller.signal.aborted || latest.slotExecution?.id !== run.slotExecution?.id) return false;
      let reason = result?.error ?? "原岗位已结束但缺少本轮回执，请检查原会话后继续";
      if ((result?.status === "idle" || result?.timedOut) && tracker.received) {
        const inspected = await host
          .raceWithAbort(
            inspectExecutionRecovery(host, latest, host.lastPaseo!),
            host.shutdownAbort.signal,
            { ms: host.reconcileTimeoutMs, message: "确认原岗位结束超时" },
          )
          .catch((error) => {
            reason = formatError(error);
            return null;
          });
        if (!isCurrent() || controller.signal.aborted) return false;
        if (inspected && !inspected.aborted && inspected.value.receipt && !inspected.value.active &&
            inspected.value.originalIdle && !inspected.value.completed?.lastError) {
          const drained = recordProgress(
            latest,
            "host",
            "execution_drained",
            "原岗位已结束并完成回执核对",
            host.now(),
          );
          finishDispatch(drained, latest.slotExecution?.id, inspected.value.completed, drained.updatedAt, true);
          await host.commitRun({ ...drained, slotExecution: null, recoveryPending: false });
          return latest.status === "running" || latest.status === "ready";
        }
        if (inspected && !inspected.aborted) {
          reason = inspected.value.completed?.lastError ?? result?.error ?? "已收到回执，但未确认原岗位空闲，请检查原会话";
        }
      }
      await host.commitRun(holdForRecovery(host, latest, reason));
      return false;
    });
  } finally {
    controller.abort();
    if (host.pendingSubmissions.get(run.id) === tracker) {
      host.recoveredAgents.delete(run.id);
      host.pendingSubmissions.delete(run.id);
    }
    if (host.turnAborts.get(run.id) === controller) host.turnAborts.delete(run.id);
  }
}

export function isReconcileCandidate(run: FactoryRun): boolean {
  if (run.recoveryPending || run.slotExecution !== undefined || run.reviewShards?.length) return false;
  if (run.requirementRevision > 1 || run.reworkRound > 0 || run.stopAt === "preview") return false;
  if (run.executionKind !== "git-code") return false;
  if (run.phase !== "build") return false;
  if (!isServiceInterruptedRun(run)) return false;
  if (run.delivery?.merged || run.repos.some((repo) => repo.merged)) return false;
  return true;
}

export async function resolveExpectedProjectCwd(
  host: Pick<RecoveryHost, "worktreeMeta" | "lastPaseo">,
  run: FactoryRun,
  paseo?: PaseoApi | null,
): Promise<string | null> {
  const meta = host.worktreeMeta.get(run.id);
  if (meta?.projectCwd?.trim()) {
    return meta.projectCwd.trim();
  }
  const activePaseo = paseo ?? host.lastPaseo;
  if (activePaseo && typeof activePaseo.projects?.list === "function") {
    try {
      const { projects } = await activePaseo.projects.list();
      const matched = projects.find((entry) => entry.projectId === run.projectId);
      if (matched?.projectRootPath?.trim()) {
        return matched.projectRootPath.trim();
      }
    } catch {}
  }
  return null;
}

export async function reconcileInterruptedRunOnce(
  host: RecoveryHost,
  runId: string,
  paseo?: PaseoApi | null,
): Promise<"matched_open_pr" | "hold" | "no_op"> {
  if (host.closed || !paseo) return "no_op";
  const snapshot = host.runs.get(runId);
  if (!snapshot || !isReconcileCandidate(snapshot)) return "no_op";
  const capturedRevision = snapshot.revision;
  const snapshotClone = structuredClone(snapshot);
  const meta = host.worktreeMeta.get(runId);
  await host.store.assertWritable();
  if (host.closed) return "no_op";
  const checkWriters = () =>
    host.raceWithAbort(
      inspectRecoveryAgents(host, snapshotClone, paseo, getRunRepos(snapshotClone)),
      host.shutdownAbort.signal,
      { ms: host.reconcileTimeoutMs, message: "核对原会话超时，请检查原会话后继续" },
    );
  let result: Awaited<ReturnType<typeof reconcileInterruptedGitRun>>;
  try {
    if ((await checkWriters()).aborted) return "no_op";
    const project = await host.raceWithAbort(
      resolveExpectedProjectCwd(host, snapshotClone, paseo),
      host.shutdownAbort.signal,
      { ms: host.reconcileTimeoutMs, message: "无法及时核对项目目录" },
    );
    if (project.aborted) return "no_op";
    result = await host.reconcileInterruptedRunImpl({
      run: snapshotClone,
      projectCwd: meta?.projectCwd ?? null,
      expectedProjectCwd: project.value,
      targetBranch: snapshotClone.baseBranch ?? meta?.baseBranch ?? null,
      exec: host.exec,
      timeoutMs: host.reconcileTimeoutMs,
      signal: host.shutdownAbort.signal,
    });
    if ((await checkWriters()).aborted) return "no_op";
  } catch (error) {
    if (host.closed) return "no_op";
    await host.enqueue(runId, async () => {
      const latest = host.runs.get(runId);
      if (latest?.revision === capturedRevision && isReconcileCandidate(latest)) {
        await host.commitRun(holdForRecovery(host, latest, formatError(error)));
      }
    });
    return "hold";
  }
  if (host.closed || result.outcome === "no_op") return "no_op";
  await host.enqueue(runId, async () => {
    if (host.closed) return;
    const latest = host.runs.get(runId);
    if (!latest || latest.revision !== capturedRevision || !isReconcileCandidate(latest)) return;
    if (result.outcome === "matched_open_pr") {
      const next = reconcileInterruptedPr(latest, result.evidence, host.now());
      if (next !== latest) {
        await host.commitRun(next);
      }
      return;
    }
    const next = recordReconcileHold(latest, result.reason, result.summary, host.now());
    if (next !== latest) {
      await host.commitRun(next);
    }
  });
  return result.outcome;
}
