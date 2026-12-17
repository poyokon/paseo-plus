import { settingsRpc } from "@getpaseo/plugin";
import type { PluginClientContext, PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import { createContext, createElement, useContext, useMemo, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import {
  DEFAULT_FACTORY_V2_SETTINGS,
  FACTORY_V2_PANEL_ID,
  FACTORY_V2_SCREEN_ID,
  factoryV2AcceptRunRpc,
  factoryV2ApprovePlanRpc,
  factoryV2ArchiveRunsRpc,
  factoryV2ControlRunRpc,
  factoryV2DeleteRunsRpc,
  factoryV2DeployStagingRpc,
  factoryV2DiscardRunRpc,
  factoryV2GetDiffRpc,
  factoryV2GetSessionDetailRpc,
  factoryV2ProbeDockerRpc,
  factoryV2RequestChangesRpc,
  factoryV2RevisePlanRpc,
  factoryV2RunChecksRpc,
  factoryV2Settings,
  factoryV2SnapshotRpc,
  factoryV2StartRunRpc,
  factoryV2WatchSubscription,
  type FactoryLegacyRunSummary,
  type FactoryRunV2,
  type FactoryV2AcceptRunInput,
  type FactoryV2ApprovePlanInput,
  type FactoryV2ArchiveRunsInput,
  type FactoryV2CheckRun,
  type FactoryV2ControlRunInput,
  type FactoryV2DeleteRunsInput,
  type FactoryV2DeployStagingInput,
  type FactoryV2Diff,
  type FactoryV2DiscardRunInput,
  type FactoryV2DockerEnv,
  type FactoryV2DockerProbeResult,
  type FactoryV2GetDiffInput,
  type FactoryV2GetSessionDetailInput,
  type FactoryV2Preview,
  type FactoryV2ProfileInfo,
  type FactoryV2RequestChangesInput,
  type FactoryV2RevisePlanInput,
  type FactoryV2RunChecksInput,
  type FactoryV2SessionDetail,
  type FactoryV2Settings,
  type FactoryV2Slot,
  type FactoryV2Snapshot,
  type FactoryV2StartRunInput,
} from "../../shared/factory-v2";
import { newestRunsFirstV2, pickWorkspaceRunV2 } from "./model";

export type FactoryV2ConnectionState = "connecting" | "connected" | "reconnecting" | "error";

export type FactoryV2StoreClient = Pick<PluginClientContext, "rpc" | "subscribe"> &
  Partial<Pick<PluginClientContext, "openScreen" | "workspaceLayout">>;

export type FactoryV2RequestChangesParams = Omit<
  FactoryV2RequestChangesInput,
  "feedback" | "selectedAdvisories"
> & {
  feedback?: string;
  selectedAdvisories?: string[];
};

export type FactoryV2RunChecksResult = {
  run: FactoryRunV2;
  checkRun?: FactoryV2CheckRun | null;
};

export type FactoryV2DeleteRunsResult = {
  deletedIds: string[];
  skippedIds: string[];
};

export type FactoryV2ArchiveRunsResult = {
  runs: FactoryRunV2[];
  archivedIds: string[];
  skippedIds: string[];
};

export type FactoryV2Actions = {
  startRun(input: FactoryV2StartRunInput): Promise<FactoryRunV2>;
  approvePlan(input: FactoryV2ApprovePlanInput): Promise<FactoryRunV2>;
  revisePlan(input: FactoryV2RevisePlanInput): Promise<FactoryRunV2>;
  acceptRun(input: FactoryV2AcceptRunInput): Promise<FactoryRunV2>;
  requestChanges(input: FactoryV2RequestChangesParams): Promise<FactoryRunV2>;
  discardRun(input: FactoryV2DiscardRunInput): Promise<FactoryRunV2>;
  controlRun(input: FactoryV2ControlRunInput): Promise<FactoryRunV2>;
  runChecks(input: FactoryV2RunChecksInput): Promise<FactoryV2RunChecksResult>;
  deleteRuns(input: FactoryV2DeleteRunsInput): Promise<FactoryV2DeleteRunsResult>;
  archiveRuns(input: FactoryV2ArchiveRunsInput): Promise<FactoryV2ArchiveRunsResult>;
  getDiff(input: FactoryV2GetDiffInput): Promise<FactoryV2Diff>;
  getSessionDetail(input: FactoryV2GetSessionDetailInput): Promise<FactoryV2SessionDetail>;
  probeDocker(env: FactoryV2DockerEnv): Promise<FactoryV2DockerProbeResult>;
  deployStaging(input: FactoryV2DeployStagingInput): Promise<{ run: FactoryRunV2; deployment: FactoryV2Preview }>;
  refresh(): Promise<void>;
  openOverview(runId?: string): boolean;
  clearActionError(): void;
};

export type FactoryV2Feed = FactoryV2Actions & {
  snapshot: FactoryV2Snapshot | null;
  runs: readonly FactoryRunV2[];
  legacyRuns: readonly FactoryLegacyRunSummary[];
  profiles: readonly FactoryV2ProfileInfo[];
  slotBindings: Record<FactoryV2Slot, string | null>;
  settings: FactoryV2Settings;
  connectionState: FactoryV2ConnectionState;
  error: string | null;
  actionError: string | null;
  lastSyncedAt: string | null;
  busyRunIds: ReadonlySet<string>;
  starting: boolean;
  isRunBusy(runId: string): boolean;
  applyRun(run: FactoryRunV2): void;
  removeRuns(runIds: readonly string[]): void;
};

export type FactoryV2Store = {
  read(): FactoryV2Feed;
  subscribe(listener: () => void): () => void;
  dispose(): void;
  applyRun(run: FactoryRunV2): void;
  removeRuns(runIds: readonly string[]): void;
  actions: FactoryV2Actions;
};

const EMPTY_SLOT_BINDINGS: Record<FactoryV2Slot, string | null> = {
  planner: null,
  builder: null,
  reviewer: null,
};

const EMPTY_BUSY_SET: ReadonlySet<string> = new Set();

function disconnectedError(): never {
  throw new Error("软件工厂尚未连接到主机");
}

const emptyActions: FactoryV2Actions = {
  async startRun() { return disconnectedError(); },
  async approvePlan() { return disconnectedError(); },
  async revisePlan() { return disconnectedError(); },
  async acceptRun() { return disconnectedError(); },
  async requestChanges() { return disconnectedError(); },
  async discardRun() { return disconnectedError(); },
  async controlRun() { return disconnectedError(); },
  async runChecks() { return disconnectedError(); },
  async deleteRuns() { return disconnectedError(); },
  async archiveRuns() { return disconnectedError(); },
  async getDiff() { return disconnectedError(); },
  async getSessionDetail() { return disconnectedError(); },
  async probeDocker() { return disconnectedError(); },
  async deployStaging() { return disconnectedError(); },
  async refresh() {},
  openOverview: () => false,
  clearActionError() {},
};

const emptyFeed: FactoryV2Feed = {
  ...emptyActions,
  snapshot: null,
  runs: [],
  legacyRuns: [],
  profiles: [],
  slotBindings: EMPTY_SLOT_BINDINGS,
  settings: DEFAULT_FACTORY_V2_SETTINGS,
  connectionState: "connecting",
  error: null,
  actionError: null,
  lastSyncedAt: null,
  busyRunIds: EMPTY_BUSY_SET,
  starting: false,
  isRunBusy: () => false,
  applyRun() {},
  removeRuns() {},
};

const readEmpty = () => emptyFeed;
const subscribeEmpty = () => () => {};

function toErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  if (typeof error === "string" && error.trim().length > 0) {
    return error;
  }
  return fallback;
}

function mergeRunsV2(previous: readonly FactoryRunV2[], incoming: readonly FactoryRunV2[]): FactoryRunV2[] {
  const runs = new Map(previous.map((run) => [run.id, run]));
  for (const run of incoming) {
    const old = runs.get(run.id);
    if (
      !old ||
      run.revision > old.revision ||
      (run.revision === old.revision && run.updatedAt > old.updatedAt)
    ) {
      runs.set(run.id, run);
    }
  }
  return [...runs.values()].sort(newestRunsFirstV2);
}

const panelTargets = new WeakMap<PluginWorkspaceLayout, { tabId: string; runId: string }>();

export function openFactoryV2Panel(layout: PluginWorkspaceLayout, runId?: string): void {
  const { tabId } = layout.open({ panelId: FACTORY_V2_PANEL_ID }, { placement: { type: "beside" } });
  if (runId) panelTargets.set(layout, { tabId, runId });
  else panelTargets.delete(layout);
}

export function factoryV2PanelRunId(layout: PluginWorkspaceLayout, tabId: string): string | null {
  const target = panelTargets.get(layout);
  return target?.tabId === tabId ? target.runId : null;
}

export type CreateFactoryV2StoreOptions = {
  firstFrameTimeoutMs?: number;
  baseRetryDelayMs?: number;
  maxRetryDelayMs?: number;
};

export function createFactoryV2Store(
  client: FactoryV2StoreClient,
  options: CreateFactoryV2StoreOptions = {},
): FactoryV2Store {
  const firstFrameTimeoutMs = options.firstFrameTimeoutMs ?? 15_000;
  const baseRetryDelayMs = options.baseRetryDelayMs ?? 500;
  const maxRetryDelayMs = options.maxRetryDelayMs ?? 30_000;

  const listeners = new Set<() => void>();
  const unconfirmed = new Set<string>();
  const known = new Set<string>();
  const removed = new Map<string, string>();
  const busyCounts = new Map<string, number>();
  const revisionFloor = new Map<string, number>();
  const optimisticRuns = new Map<string, { token: number; baseRevision: number; run: FactoryRunV2 }>();

  let confirmedSnapshot: FactoryV2Snapshot | null = null;
  let optimisticSeq = 0;
  let initialized = false;
  let generation = 0;
  let refreshId = 0;
  let failures = 0;
  let startingCount = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let handle: ReturnType<PluginClientContext["subscribe"]> | undefined;

  function isRunBusy(runId: string): boolean {
    return (busyCounts.get(runId) ?? 0) > 0;
  }

  function snapshotWithRuns(base: FactoryV2Snapshot | null, runs: FactoryRunV2[]): FactoryV2Snapshot {
    if (base) {
      return { ...base, runs };
    }
    return {
      runs,
      legacyRuns: [],
      profiles: [],
      slotBindings: { ...EMPTY_SLOT_BINDINGS },
      settings: DEFAULT_FACTORY_V2_SETTINGS,
    };
  }

  function projectSnapshot(base: FactoryV2Snapshot | null): FactoryV2Snapshot | null {
    if (!base) return null;
    if (optimisticRuns.size === 0) return base;
    let changed = false;
    const projected = base.runs.map((run) => {
      const optimistic = optimisticRuns.get(run.id);
      if (optimistic && run.revision <= optimistic.baseRevision) {
        changed = true;
        return optimistic.run;
      }
      return run;
    });
    return changed ? { ...base, runs: projected.sort(newestRunsFirstV2) } : base;
  }

  function recordConfirmedRevision(run: FactoryRunV2): boolean {
    const floor = revisionFloor.get(run.id);
    if (floor !== undefined && run.revision < floor) {
      return false;
    }
    if (floor === undefined || run.revision > floor) {
      revisionFloor.set(run.id, run.revision);
    }
    const optimistic = optimisticRuns.get(run.id);
    if (optimistic && run.revision > optimistic.baseRevision) {
      optimisticRuns.delete(run.id);
    }
    return true;
  }

  function openOverview(runId?: string): boolean {
    if (typeof client.openScreen !== "function") return false;
    try {
      client.openScreen(
        runId
          ? { screenId: FACTORY_V2_SCREEN_ID, params: { runId } }
          : { screenId: FACTORY_V2_SCREEN_ID },
      );
      return true;
    } catch {
      return false;
    }
  }

  function clearActionError(): void {
    if (feed.actionError !== null) {
      publish({ actionError: null });
    }
  }

  function publish(patch: Partial<FactoryV2Feed>): void {
    const nextSnapshot = patch.snapshot !== undefined ? patch.snapshot : feed.snapshot;
    feed = {
      ...feed,
      ...patch,
      snapshot: nextSnapshot,
      runs: nextSnapshot?.runs ?? [],
      legacyRuns: nextSnapshot?.legacyRuns ?? [],
      profiles: nextSnapshot?.profiles ?? [],
      slotBindings: nextSnapshot?.slotBindings ?? EMPTY_SLOT_BINDINGS,
      settings: nextSnapshot?.settings ?? DEFAULT_FACTORY_V2_SETTINGS,
    };
    for (const listener of listeners) {
      listener();
    }
  }

  function publishBusyState(): void {
    publish({
      busyRunIds: new Set(busyCounts.keys()),
      starting: startingCount > 0,
    });
  }

  function beginBusy(runIds: readonly string[]): () => void {
    for (const id of runIds) {
      busyCounts.set(id, (busyCounts.get(id) ?? 0) + 1);
    }
    publishBusyState();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const id of runIds) {
        const next = (busyCounts.get(id) ?? 1) - 1;
        if (next <= 0) busyCounts.delete(id);
        else busyCounts.set(id, next);
      }
      publishBusyState();
    };
  }

  function applyRun(run: FactoryRunV2): void {
    removed.delete(run.id);
    if (!recordConfirmedRevision(run)) {
      return;
    }
    const current = confirmedSnapshot;
    if (!current?.runs.some((item) => item.id === run.id)) {
      unconfirmed.add(run.id);
    }
    known.add(run.id);
    const runs = mergeRunsV2(current?.runs ?? [], [run]);
    confirmedSnapshot = snapshotWithRuns(current, runs);
    publish({
      snapshot: projectSnapshot(confirmedSnapshot),
      lastSyncedAt: new Date().toISOString(),
    });
  }

  function removeRuns(runIds: readonly string[]): void {
    const ids = new Set(runIds.map((id) => id.trim()).filter(Boolean));
    if (ids.size === 0) return;
    const removedAt = new Date().toISOString();
    for (const id of ids) {
      removed.set(id, removedAt);
      unconfirmed.delete(id);
      known.delete(id);
      optimisticRuns.delete(id);
      revisionFloor.delete(id);
    }
    if (confirmedSnapshot) {
      const runs = confirmedSnapshot.runs.filter((run) => !ids.has(run.id));
      confirmedSnapshot = { ...confirmedSnapshot, runs };
      publish({
        snapshot: projectSnapshot(confirmedSnapshot),
        lastSyncedAt: removedAt,
      });
    }
  }

  function maybeAutoOpenPanel(run: FactoryRunV2, settings: FactoryV2Settings): void {
    if (!settings.autoOpenPanel || typeof client.workspaceLayout !== "function") return;
    try {
      openFactoryV2Panel(client.workspaceLayout(run.workspaceId), run.id);
    } catch {
    }
  }

  function receive(snapshot: FactoryV2Snapshot, live: boolean): void {
    const current = confirmedSnapshot;
    const snapshotUpdatedAt = snapshot.updatedAt ?? "";
    const currentUpdatedAt = current?.updatedAt ?? "";
    const older =
      Boolean(current) &&
      snapshotUpdatedAt.length > 0 &&
      currentUpdatedAt.length > 0 &&
      snapshotUpdatedAt < currentUpdatedAt;

    const incomingIds = new Set(snapshot.runs.map((run) => run.id));
    for (const [id, removedAt] of removed) {
      if (!incomingIds.has(id) && (!snapshotUpdatedAt || snapshotUpdatedAt > removedAt)) {
        removed.delete(id);
      }
    }
    for (const id of incomingIds) {
      unconfirmed.delete(id);
    }

    const previous =
      current?.runs.filter(
        (run) =>
          older ||
          incomingIds.has(run.id) ||
          unconfirmed.has(run.id) ||
          optimisticRuns.has(run.id) ||
          (snapshotUpdatedAt.length > 0 && run.updatedAt >= snapshotUpdatedAt),
      ) ?? [];

    const incoming = snapshot.runs.filter((run) => {
      const removedAt = removed.get(run.id);
      const allowAfterRemoval =
        removedAt === undefined ||
        (snapshotUpdatedAt.length > 0 && snapshotUpdatedAt > removedAt);
      if (!allowAfterRemoval || (older && !previous.some((item) => item.id === run.id))) {
        return false;
      }
      return recordConfirmedRevision(run);
    });

    const runs = mergeRunsV2(previous, incoming);
    const baseSnapshot = older && current ? current : snapshot;
    confirmedSnapshot = { ...baseSnapshot, runs };
    const nextSnapshot = projectSnapshot(confirmedSnapshot) ?? confirmedSnapshot;

    publish({
      snapshot: nextSnapshot,
      lastSyncedAt: new Date().toISOString(),
      error: null,
      connectionState: live || (handle && failures === 0) ? "connected" : "reconnecting",
    });

    for (const run of runs) {
      if (!known.has(run.id)) {
        known.add(run.id);
        if (initialized && run.status === "running") {
          maybeAutoOpenPanel(run, nextSnapshot.settings);
        }
      }
    }
    initialized = true;
  }

  async function runAction<T>(
    runIds: readonly string[],
    fallbackError: string,
    executor: () => Promise<T>,
  ): Promise<T> {
    if (feed.actionError !== null) {
      publish({ actionError: null });
    }
    const release = runIds.length > 0 ? beginBusy(runIds) : null;
    try {
      return await executor();
    } catch (error) {
      publish({ actionError: toErrorMessage(error, fallbackError) });
      throw error;
    } finally {
      release?.();
    }
  }

  async function runOptimisticMutation(
    runId: string,
    fallbackError: string,
    buildOptimistic: (base: FactoryRunV2, nowIso: string) => FactoryRunV2,
    executor: () => Promise<FactoryRunV2>,
  ): Promise<FactoryRunV2> {
    const base = confirmedSnapshot?.runs.find((item) => item.id === runId) ?? null;
    const token = ++optimisticSeq;
    if (base) {
      const nowIso = new Date().toISOString();
      optimisticRuns.set(runId, {
        token,
        baseRevision: base.revision,
        run: buildOptimistic(base, nowIso),
      });
      publish({ snapshot: projectSnapshot(confirmedSnapshot) });
    }
    const clearOptimistic = () => {
      if (optimisticRuns.get(runId)?.token === token) {
        optimisticRuns.delete(runId);
        return true;
      }
      return false;
    };
    return runAction([runId], fallbackError, async () => {
      try {
        const confirmed = await executor();
        clearOptimistic();
        applyRun(confirmed);
        return confirmed;
      } catch (error) {
        if (clearOptimistic()) {
          publish({ snapshot: projectSnapshot(confirmedSnapshot) });
        }
        throw error;
      }
    });
  }

  async function startRun(input: FactoryV2StartRunInput): Promise<FactoryRunV2> {
    if (feed.actionError !== null) {
      publish({ actionError: null });
    }
    startingCount += 1;
    publishBusyState();
    try {
      const result = await client.rpc(factoryV2StartRunRpc, input);
      applyRun(result.run);
      return result.run;
    } catch (error) {
      publish({ actionError: toErrorMessage(error, "启动任务失败") });
      throw error;
    } finally {
      startingCount = Math.max(0, startingCount - 1);
      publishBusyState();
    }
  }

  function appendConstraints(
    existing: readonly string[],
    additions: readonly (string | null | undefined)[],
  ): string[] {
    const seen = new Set(existing.map((item) => item.trim()).filter(Boolean));
    const next = [...existing];
    for (const item of additions) {
      const trimmed = item?.trim() ?? "";
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
        next.push(trimmed);
      }
    }
    return next;
  }

  async function approvePlan(input: FactoryV2ApprovePlanInput): Promise<FactoryRunV2> {
    return runOptimisticMutation(
      input.runId,
      "批准方案失败",
      (base, nowIso) => {
        const mergedAnswers = input.answers
          ? { ...base.planAnswers, ...input.answers }
          : base.planAnswers;
        const trimmedNote = input.note?.trim() ?? "";
        const answerConstraints = input.answers
          ? Object.entries(input.answers)
              .filter(([, value]) => value.trim().length > 0)
              .map(([key, value]) => {
                const question = base.plan?.questions.find((item) => item.id === key);
                const label = question?.prompt.trim() || key;
                return `${label}：${value.trim()}`;
              })
          : [];
        return {
          ...base,
          phase: "build",
          status: "running",
          activeSlot: "builder",
          planAnswers: mergedAnswers,
          planNote: trimmedNote.length > 0 ? trimmedNote : base.planNote,
          confirmedConstraints: appendConstraints(base.confirmedConstraints, [
            ...answerConstraints,
            trimmedNote,
          ]),
          lastError: null,
          updatedAt: nowIso,
        };
      },
      async () => (await client.rpc(factoryV2ApprovePlanRpc, input)).run,
    );
  }

  async function revisePlan(input: FactoryV2RevisePlanInput): Promise<FactoryRunV2> {
    return runOptimisticMutation(
      input.runId,
      "提交调整意见失败",
      (base, nowIso) => ({
        ...base,
        phase: "prepare",
        status: "running",
        activeSlot: "planner",
        confirmedConstraints: appendConstraints(base.confirmedConstraints, [input.feedback]),
        lastError: null,
        updatedAt: nowIso,
      }),
      async () => (await client.rpc(factoryV2RevisePlanRpc, input)).run,
    );
  }

  async function acceptRun(input: FactoryV2AcceptRunInput): Promise<FactoryRunV2> {
    const base = confirmedSnapshot?.runs.find((item) => item.id === input.runId) ?? null;
    const isBlockedGitDelivery =
      (base?.review?.blockers.length ?? 0) > 0 &&
      (input.mode === "merge-local" || input.mode === "push-pr") &&
      !input.allowBlockedAccept;
    if (isBlockedGitDelivery) {
      return runAction([input.runId], "采纳交付失败", async () => {
        const confirmed = (await client.rpc(factoryV2AcceptRunRpc, input)).run;
        applyRun(confirmed);
        return confirmed;
      });
    }
    return runOptimisticMutation(
      input.runId,
      "采纳交付失败",
      (current, nowIso) => ({
        ...current,
        phase: "done",
        status: "done",
        activeSlot: null,
        lastError: null,
        completedAt: nowIso,
        updatedAt: nowIso,
        delivery: {
          mode: input.mode,
          targetBranch: input.mode === "complete-report" ? null : (input.targetBranch ?? null),
          prUrl: null,
          commitSha:
            input.mode === "complete-report"
              ? null
              : (current.review?.commitSha ?? current.build?.commitSha ?? null),
          worktreeCleaned:
            input.mode === "complete-report"
              ? false
              : Boolean(input.cleanupWorktree && current.worktreeIsolated),
          summary:
            input.mode === "complete-report" ? "正在完成并归档报告…" : "正在完成交付…",
          at: nowIso,
        },
      }),
      async () => (await client.rpc(factoryV2AcceptRunRpc, input)).run,
    );
  }

  async function requestChanges(input: FactoryV2RequestChangesParams): Promise<FactoryRunV2> {
    return runOptimisticMutation(
      input.runId,
      "提交修改要求失败",
      (base, nowIso) => ({
        ...base,
        phase: "build",
        status: "running",
        activeSlot: "builder",
        reworkRound: 0,
        confirmedConstraints: appendConstraints(base.confirmedConstraints, [
          input.feedback,
          ...(input.selectedAdvisories ?? []),
        ]),
        lastError: null,
        updatedAt: nowIso,
      }),
      async () =>
        (
          await client.rpc(factoryV2RequestChangesRpc, {
            ...input,
            feedback: input.feedback ?? "",
            selectedAdvisories: input.selectedAdvisories ?? [],
          })
        ).run,
    );
  }

  async function discardRun(input: FactoryV2DiscardRunInput): Promise<FactoryRunV2> {
    return runOptimisticMutation(
      input.runId,
      "放弃任务失败",
      (base, nowIso) => ({
        ...base,
        phase: "canceled",
        status: "canceled",
        activeSlot: null,
        lastError: null,
        completedAt: nowIso,
        updatedAt: nowIso,
      }),
      async () => (await client.rpc(factoryV2DiscardRunRpc, input)).run,
    );
  }

  async function controlRun(input: FactoryV2ControlRunInput): Promise<FactoryRunV2> {
    return runOptimisticMutation(
      input.runId,
      "控制任务失败",
      (base, nowIso) => ({
        ...base,
        status: input.action === "pause" ? "interrupted" : "running",
        activeSlot:
          input.action === "pause"
            ? null
            : base.activeSlot ?? (base.phase === "prepare" ? "planner" : base.phase === "build" ? "builder" : null),
        lastError: input.action === "pause" ? base.lastError : null,
        updatedAt: nowIso,
      }),
      async () => (await client.rpc(factoryV2ControlRunRpc, input)).run,
    );
  }

  async function runChecks(input: FactoryV2RunChecksInput): Promise<FactoryV2RunChecksResult> {
    return runAction([input.runId], "执行验证失败", async () => {
      const result = await client.rpc(factoryV2RunChecksRpc, input);
      applyRun(result.run);
      return result;
    });
  }

  async function deleteRuns(input: FactoryV2DeleteRunsInput): Promise<FactoryV2DeleteRunsResult> {
    return runAction(input.runIds, "删除任务记录失败", async () => {
      const result = await client.rpc(factoryV2DeleteRunsRpc, input);
      removeRuns(result.deletedIds);
      return result;
    });
  }

  async function archiveRuns(input: FactoryV2ArchiveRunsInput): Promise<FactoryV2ArchiveRunsResult> {
    const label = input.archived === false ? "恢复归档记录失败" : "归档任务记录失败";
    return runAction(input.runIds, label, async () => {
      const result = await client.rpc(factoryV2ArchiveRunsRpc, input);
      for (const updated of result.runs) {
        applyRun(updated);
      }
      return result;
    });
  }

  async function getDiff(input: FactoryV2GetDiffInput): Promise<FactoryV2Diff> {
    return client.rpc(factoryV2GetDiffRpc, input);
  }

  async function getSessionDetail(input: FactoryV2GetSessionDetailInput): Promise<FactoryV2SessionDetail> {
    return client.rpc(factoryV2GetSessionDetailRpc, input);
  }

  async function probeDocker(env: FactoryV2DockerEnv): Promise<FactoryV2DockerProbeResult> {
    const res = await client.rpc(factoryV2ProbeDockerRpc, { env });
    return res.result;
  }

  async function deployStaging(
    input: FactoryV2DeployStagingInput,
  ): Promise<{ run: FactoryRunV2; deployment: FactoryV2Preview }> {
    return runAction([input.runId], "发布到 Staging 失败", async () => {
      const result = await client.rpc(factoryV2DeployStagingRpc, input);
      applyRun(result.run);
      return result;
    });
  }

  async function refresh(): Promise<void> {
    const request = ++refreshId;
    const synced = feed.lastSyncedAt;
    try {
      const snapshot = await client.rpc(factoryV2SnapshotRpc, {});
      if (request === refreshId) {
        receive(snapshot, false);
      }
    } catch (error) {
      if (request === refreshId && feed.lastSyncedAt === synced) {
        publish({
          error: toErrorMessage(error, "刷新失败"),
          connectionState: "error",
        });
      }
    }
  }

  function disconnect(): void {
    generation += 1;
    const old = handle;
    handle = undefined;
    void old?.release().catch(() => {});
    clearTimeout(timer);
    timer = undefined;
  }

  function connect(): void {
    if (listeners.size === 0) return;
    const token = ++generation;
    function retry(error?: Error): void {
      if (generation !== token) return;
      disconnect();
      const delay = Math.min(maxRetryDelayMs, baseRetryDelayMs * 2 ** failures);
      failures = Math.min(failures + 1, 6);
      timer = setTimeout(connect, delay);
      publish({
        connectionState: "reconnecting",
        error: error?.message ?? "实时订阅已关闭",
      });
    }
    timer = setTimeout(() => retry(new Error("主机未返回首帧数据，正在重新连接")), firstFrameTimeoutMs);
    try {
      const subscription = client.subscribe(
        factoryV2WatchSubscription,
        {},
        (snapshot) => {
          if (generation !== token) return;
          clearTimeout(timer);
          timer = undefined;
          failures = 0;
          receive(snapshot, true);
        },
        { onClosed: ({ error }) => retry(error) },
      );
      void subscription.ready.catch((error) => {
        retry(error instanceof Error ? error : new Error(toErrorMessage(error, "实时订阅连接失败")));
      });
      if (generation === token) {
        handle = subscription;
      } else {
        void subscription.release().catch(() => {});
      }
    } catch (error) {
      retry(error instanceof Error ? error : new Error(toErrorMessage(error, "实时订阅初始化失败")));
    }
  }

  function dispose(): void {
    listeners.clear();
    disconnect();
    refreshId += 1;
    failures = 0;
    busyCounts.clear();
    optimisticRuns.clear();
    revisionFloor.clear();
    startingCount = 0;
    feed = {
      ...feed,
      connectionState: "connecting",
      error: null,
      busyRunIds: EMPTY_BUSY_SET,
      starting: false,
    };
  }

  function subscribe(listener: () => void): () => void {
    const notify = () => listener();
    listeners.add(notify);
    if (listeners.size === 1) {
      connect();
    }
    return () => {
      if (!listeners.delete(notify) || listeners.size > 0) return;
      disconnect();
      refreshId += 1;
      failures = 0;
      feed = { ...feed, connectionState: "connecting", error: null };
    };
  }

  const actions: FactoryV2Actions = {
    startRun,
    approvePlan,
    revisePlan,
    acceptRun,
    requestChanges,
    discardRun,
    controlRun,
    runChecks,
    deleteRuns,
    archiveRuns,
    getDiff,
    getSessionDetail,
    probeDocker,
    deployStaging,
    refresh,
    openOverview,
    clearActionError,
  };

  let feed: FactoryV2Feed = {
    ...emptyFeed,
    ...actions,
    isRunBusy,
    applyRun,
    removeRuns,
  };

  const storeApi: FactoryV2Store = {
    read: () => feed,
    subscribe,
    dispose() {
      dispose();
      const channels = sessionChannelsByStore.get(storeApi);
      if (channels) {
        for (const ch of channels.values()) {
          if (ch.timer) {
            clearInterval(ch.timer);
            ch.timer = undefined;
          }
          ch.listeners.clear();
          ch.pollingRefs = 0;
        }
        channels.clear();
      }
    },
    applyRun,
    removeRuns,
    actions,
  };
  return storeApi;
}

const installations = new WeakMap<PluginClientContext, FactoryV2Store>();
const StoreContext = createContext<FactoryV2Store | null>(null);
export const factoryV2SettingsRpc = settingsRpc(factoryV2Settings.id);

function installationStore(client: PluginClientContext): FactoryV2Store {
  let store = installations.get(client);
  if (!store) {
    store = createFactoryV2Store(client);
    installations.set(client, store);
  }
  return store;
}

export function FactoryV2StoreProvider({
  store,
  children,
}: {
  store: FactoryV2Store;
  children: ReactNode;
}) {
  return createElement(StoreContext.Provider, { value: store }, children);
}

export function withFactoryV2Store<Props extends object>(
  client: PluginClientContext,
  Component: ComponentType<Props>,
) {
  const store = installationStore(client);
  return function FactoryV2Surface(props: Props) {
    return createElement(
      StoreContext.Provider,
      { value: store },
      createElement(Component, props),
    );
  };
}

export function connectFactoryV2Store(client: PluginClientContext): () => void {
  return installationStore(client).subscribe(() => {});
}

export function useFactoryV2Feed(): FactoryV2Feed {
  const store = useContext(StoreContext);
  return useSyncExternalStore(
    store?.subscribe ?? subscribeEmpty,
    store?.read ?? readEmpty,
    readEmpty,
  );
}

export function useFactoryV2Snapshot(): FactoryV2Snapshot | null {
  return useFactoryV2Feed().snapshot;
}

export function useFactoryV2Actions(): FactoryV2Actions {
  return useContext(StoreContext)?.actions ?? emptyActions;
}

export function useWorkspaceFactoryV2Run(workspaceId: string): FactoryRunV2 | null {
  const feed = useFactoryV2Feed();
  return pickWorkspaceRunV2(feed.runs, workspaceId);
}

export function createFactoryV2Clock() {
  let now = Date.now();
  let timer: ReturnType<typeof setInterval> | undefined;
  const listeners = new Set<() => void>();
  return {
    read: () => now,
    subscribe(listener: () => void) {
      const notify = () => listener();
      listeners.add(notify);
      if (listeners.size === 1) {
        now = Date.now();
        timer = setInterval(() => {
          now = Date.now();
          for (const update of listeners) update();
        }, 1000);
      }
      return () => {
        if (!listeners.delete(notify) || listeners.size > 0) return;
        clearInterval(timer);
        timer = undefined;
      };
    },
  };
}

const clock = createFactoryV2Clock();

export function useFactoryV2Clock(running: boolean): number {
  return useSyncExternalStore(
    running ? clock.subscribe : subscribeEmpty,
    clock.read,
    clock.read,
  );
}

export type FactoryV2SessionDetailState = {
  detail: FactoryV2SessionDetail | null;
  loading: boolean;
  error: string | null;
};

export type FactoryV2SessionDetailHandle = FactoryV2SessionDetailState & {
  refresh(): Promise<void>;
};

const EMPTY_SESSION_DETAIL_STATE: FactoryV2SessionDetailState = {
  detail: null,
  loading: false,
  error: null,
};

type SessionDetailChannel = {
  state: FactoryV2SessionDetailState;
  listeners: Set<() => void>;
  timer?: ReturnType<typeof setInterval>;
  requestSeq: number;
  pollingRefs: number;
  refresh(silent?: boolean): Promise<void>;
  subscribe(listener: () => void, poll: boolean): () => void;
};

const sessionChannelsByStore = new WeakMap<FactoryV2Store, Map<string, SessionDetailChannel>>();
const SESSION_POLL_MS = 4_000;

function getSessionChannel(
  store: FactoryV2Store,
  runId: string,
  agentId: string,
): SessionDetailChannel {
  let map = sessionChannelsByStore.get(store);
  if (!map) {
    map = new Map<string, SessionDetailChannel>();
    sessionChannelsByStore.set(store, map);
  }
  const key = `${runId}:${agentId}`;
  let channel = map.get(key);
  if (!channel) {
    const created: SessionDetailChannel = {
      state: EMPTY_SESSION_DETAIL_STATE,
      listeners: new Set<() => void>(),
      requestSeq: 0,
      pollingRefs: 0,
      async refresh(silent = false) {
        const seq = ++created.requestSeq;
        if (!silent) {
          created.state = {
            ...created.state,
            loading: true,
            error: null,
          };
          for (const listener of created.listeners) listener();
        }
        try {
          const detail = await store.actions.getSessionDetail({
            runId,
            agentId,
            limit: 80,
          });
          if (created.requestSeq !== seq) return;
          created.state = {
            detail,
            loading: false,
            error: detail.error ?? null,
          };
        } catch (error) {
          if (created.requestSeq !== seq) return;
          created.state = {
            ...created.state,
            loading: false,
            error: toErrorMessage(error, "无法读取会话详情"),
          };
        }
        for (const listener of created.listeners) listener();
      },
      subscribe(listener: () => void, poll: boolean) {
        const notify = () => listener();
        created.listeners.add(notify);
        if (poll) {
          created.pollingRefs += 1;
          if (!created.timer) {
            created.timer = setInterval(() => {
              void created.refresh(true);
            }, SESSION_POLL_MS);
          }
        }
        if (created.listeners.size === 1) {
          void created.refresh(Boolean(created.state.detail));
        }
        return () => {
          created.listeners.delete(notify);
          if (poll) {
            created.pollingRefs = Math.max(0, created.pollingRefs - 1);
            if (created.pollingRefs === 0 && created.timer) {
              clearInterval(created.timer);
              created.timer = undefined;
            }
          }
        };
      },
    };
    map.set(key, created);
    channel = created;
  }
  return channel;
}

export function useFactoryV2SessionDetail(
  runId: string,
  agentId: string,
  options: { enabled?: boolean; poll?: boolean } = {},
): FactoryV2SessionDetailHandle {
  const store = useContext(StoreContext);
  const enabled = options.enabled ?? true;
  const poll = options.poll ?? false;
  const channel = useMemo(
    () => (store && enabled ? getSessionChannel(store, runId, agentId) : null),
    [store, enabled, runId, agentId],
  );
  const subscribe = useMemo(
    () => (channel ? (listener: () => void) => channel.subscribe(listener, poll) : subscribeEmpty),
    [channel, poll],
  );
  const read = useMemo(
    () => (channel ? () => channel.state : () => EMPTY_SESSION_DETAIL_STATE),
    [channel],
  );
  const state = useSyncExternalStore(subscribe, read, () => EMPTY_SESSION_DETAIL_STATE);
  return {
    ...state,
    refresh: () => (channel ? channel.refresh(false) : Promise.resolve()),
  };
}
