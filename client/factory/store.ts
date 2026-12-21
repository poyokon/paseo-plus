import { settingsRpc } from "@getpaseo/plugin";
import type { PluginClientContext, PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import { createContext, createElement, useContext, useMemo, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import {
  DEFAULT_FACTORY_SETTINGS,
  FACTORY_PANEL_ID,
  FACTORY_SCREEN_ID,
  factoryAcceptRunRpc,
  factoryApprovePlanRpc,
  factoryArchiveRunsRpc,
  factoryCloseExternalPrRpc,
  factoryControlRunRpc,
  factoryDeleteRunsRpc,
  factoryDeployStagingRpc,
  factoryDiscardRunRpc,
  factoryDiscardRunsRpc,
  factoryInspectRunWorktreesRpc,
  factoryGetDiffRpc,
  factoryGetSessionDetailRpc,
  factoryProbeDockerRpc,
  factoryRequestChangesRpc,
  factoryRevisePlanRpc,
  factoryRunChecksRpc,
  factorySettings,
  factorySnapshotRpc,
  factoryStartRunRpc,
  factorySyncPrStatusRpc,
  factorySyncRemoteHeadRpc,
  factoryWatchSubscription,
  type FactoryAcceptRunInput,
  type FactoryApprovePlanInput,
  type FactoryArchiveRunsInput,
  type FactoryCheckRun,
  type FactoryCloseExternalPrInput,
  type FactoryControlRunInput,
  type FactoryDeleteRunsInput,
  type FactoryDeployStagingInput,
  type FactoryDiff,
  type FactoryDiscardRunInput,
  type FactoryDiscardRunsInput,
  type FactoryDiscardRunsResult,
  type FactoryBatchSkip,
  type FactoryRunSafety,
  type FactoryDockerEnv,
  type FactoryDockerProbeResult,
  type FactoryGetDiffInput,
  type FactoryGetSessionDetailInput,
  type FactoryPreview,
  type FactoryProfileInfo,
  type FactoryRequestChangesInput,
  type FactoryRevisePlanInput,
  type FactoryRun,
  type FactoryRunChecksInput,
  type FactorySessionDetail,
  type FactorySettings,
  type FactorySlot,
  type FactorySnapshot,
  type FactoryStartRunInput,
  type FactorySyncPrStatusInput,
  type FactorySyncPrStatusResult,
  type FactorySyncRemoteHeadInput,
} from "../../shared/factory";
import { newestRunsFirst, pickWorkspaceRun } from "./model";

export type FactoryConnectionState = "connecting" | "connected" | "reconnecting" | "error";

export type FactoryStoreClient = Pick<PluginClientContext, "rpc" | "subscribe"> &
  Partial<Pick<PluginClientContext, "openScreen" | "workspaceLayout">>;

export type FactoryRequestChangesParams = Omit<
  FactoryRequestChangesInput,
  "feedback" | "selectedAdvisories"
> & {
  feedback?: string;
  selectedAdvisories?: string[];
};

export type FactoryRunChecksResult = {
  run: FactoryRun;
  checkRun?: FactoryCheckRun | null;
};

export type FactoryDeleteRunsResult = {
  deletedIds: string[];
  skippedIds: string[];
  skipped?: FactoryBatchSkip[];
};

export type FactoryArchiveRunsResult = {
  runs: FactoryRun[];
  archivedIds: string[];
  skippedIds: string[];
};

export type FactoryActions = {
  startRun(input: FactoryStartRunInput): Promise<FactoryRun>;
  approvePlan(input: FactoryApprovePlanInput): Promise<FactoryRun>;
  revisePlan(input: FactoryRevisePlanInput): Promise<FactoryRun>;
  acceptRun(input: FactoryAcceptRunInput): Promise<FactoryRun>;
  requestChanges(input: FactoryRequestChangesParams): Promise<FactoryRun>;
  discardRun(input: FactoryDiscardRunInput): Promise<FactoryRun>;
  controlRun(input: FactoryControlRunInput): Promise<FactoryRun>;
  syncPrStatus(input: FactorySyncPrStatusInput): Promise<FactorySyncPrStatusResult>;
  syncRemoteHead(input: FactorySyncRemoteHeadInput): Promise<FactoryRun>;
  closeExternalPr(input: FactoryCloseExternalPrInput): Promise<FactoryRun>;
  runChecks(input: FactoryRunChecksInput): Promise<FactoryRunChecksResult>;
  inspectRunWorktrees(runIds: readonly string[]): Promise<FactoryRunSafety[]>;
  discardRuns(input: FactoryDiscardRunsInput): Promise<FactoryDiscardRunsResult>;
  deleteRuns(input: FactoryDeleteRunsInput): Promise<FactoryDeleteRunsResult>;
  archiveRuns(input: FactoryArchiveRunsInput): Promise<FactoryArchiveRunsResult>;
  getDiff(input: FactoryGetDiffInput): Promise<FactoryDiff>;
  getSessionDetail(input: FactoryGetSessionDetailInput): Promise<FactorySessionDetail>;
  probeDocker(env: FactoryDockerEnv): Promise<FactoryDockerProbeResult>;
  deployStaging(input: FactoryDeployStagingInput): Promise<{ run: FactoryRun; deployment: FactoryPreview }>;
  refresh(): Promise<void>;
  openOverview(runId?: string): boolean;
  clearActionError(): void;
};

export type FactoryFeed = FactoryActions & {
  onSampleAction?: () => void;
  snapshot: FactorySnapshot | null;
  runs: readonly FactoryRun[];
  profiles: readonly FactoryProfileInfo[];
  slotBindings: Record<FactorySlot, string | null>;
  settings: FactorySettings;
  connectionState: FactoryConnectionState;
  error: string | null;
  actionError: string | null;
  lastSyncedAt: string | null;
  busyRunIds: ReadonlySet<string>;
  starting: boolean;
  isRunBusy(runId: string): boolean;
  applyRun(run: FactoryRun): void;
  removeRuns(runIds: readonly string[]): void;
};

export type FactoryStore = {
  read(): FactoryFeed;
  subscribe(listener: () => void): () => void;
  dispose(): void;
  applyRun(run: FactoryRun): void;
  removeRuns(runIds: readonly string[]): void;
  actions: FactoryActions;
};

const EMPTY_SLOT_BINDINGS: Record<FactorySlot, string | null> = {
  planner: null,
  builder: null,
  reviewer: null,
};

const EMPTY_BUSY_SET: ReadonlySet<string> = new Set();

function disconnectedError(): never {
  throw new Error("软件工厂尚未连接到主机");
}

const emptyActions: FactoryActions = {
  async startRun() { return disconnectedError(); },
  async approvePlan() { return disconnectedError(); },
  async revisePlan() { return disconnectedError(); },
  async acceptRun() { return disconnectedError(); },
  async requestChanges() { return disconnectedError(); },
  async discardRun() { return disconnectedError(); },
  async controlRun() { return disconnectedError(); },
  async syncPrStatus() { return disconnectedError(); },
  async syncRemoteHead() { return disconnectedError(); },
  async closeExternalPr() { return disconnectedError(); },
  async runChecks() { return disconnectedError(); },
  async inspectRunWorktrees() { return disconnectedError(); },
  async discardRuns() { return disconnectedError(); },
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

const emptyFeed: FactoryFeed = {
  ...emptyActions,
  snapshot: null,
  runs: [],
  profiles: [],
  slotBindings: EMPTY_SLOT_BINDINGS,
  settings: DEFAULT_FACTORY_SETTINGS,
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

export function conversationSampleStore(run: FactoryRun, onSampleAction: () => void): FactoryStore {
  const feed: FactoryFeed = {
    ...emptyFeed, connectionState: "connected", runs: [run], onSampleAction,
    openOverview: () => { onSampleAction(); return false; },
  };
  return {
    read: () => feed, subscribe: subscribeEmpty, dispose() {}, actions: emptyActions,
    applyRun: feed.applyRun, removeRuns: feed.removeRuns,
  };
}

function toErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  if (typeof error === "string" && error.trim().length > 0) {
    return error;
  }
  return fallback;
}

function mergeRuns(previous: readonly FactoryRun[], incoming: readonly FactoryRun[]): FactoryRun[] {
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
  return [...runs.values()].sort(newestRunsFirst);
}

const panelTargets = new WeakMap<PluginWorkspaceLayout, { tabId: string; runId: string }>();

export function openFactoryPanel(layout: PluginWorkspaceLayout, runId?: string): void {
  const { tabId } = layout.open({ panelId: FACTORY_PANEL_ID }, { placement: { type: "focused" } });
  if (runId) panelTargets.set(layout, { tabId, runId });
  else panelTargets.delete(layout);
}

export function factoryPanelRunId(layout: PluginWorkspaceLayout, tabId: string): string | null {
  const target = panelTargets.get(layout);
  return target?.tabId === tabId ? target.runId : null;
}

export type CreateFactoryStoreOptions = {
  firstFrameTimeoutMs?: number;
  baseRetryDelayMs?: number;
  maxRetryDelayMs?: number;
};

export function createFactoryStore(
  client: FactoryStoreClient,
  options: CreateFactoryStoreOptions = {},
): FactoryStore {
  const firstFrameTimeoutMs = options.firstFrameTimeoutMs ?? 15_000;
  const baseRetryDelayMs = options.baseRetryDelayMs ?? 500;
  const maxRetryDelayMs = options.maxRetryDelayMs ?? 30_000;

  const listeners = new Set<() => void>();
  const unconfirmed = new Set<string>();
  const known = new Set<string>();
  const removed = new Map<string, string>();
  const busyCounts = new Map<string, number>();
  const revisionFloor = new Map<string, number>();
  const optimisticRuns = new Map<string, { token: number; baseRevision: number; run: FactoryRun }>();

  let confirmedSnapshot: FactorySnapshot | null = null;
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

  function snapshotWithRuns(base: FactorySnapshot | null, runs: FactoryRun[]): FactorySnapshot {
    if (base) {
      return { ...base, runs };
    }
    return {
      runs,
      profiles: [],
      slotBindings: { ...EMPTY_SLOT_BINDINGS },
      settings: DEFAULT_FACTORY_SETTINGS,
    };
  }

  function projectSnapshot(base: FactorySnapshot | null): FactorySnapshot | null {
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
    return changed ? { ...base, runs: projected.sort(newestRunsFirst) } : base;
  }

  function recordConfirmedRevision(run: FactoryRun): boolean {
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
          ? { screenId: FACTORY_SCREEN_ID, params: { runId } }
          : { screenId: FACTORY_SCREEN_ID },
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

  function publish(patch: Partial<FactoryFeed>): void {
    const nextSnapshot = patch.snapshot !== undefined ? patch.snapshot : feed.snapshot;
    const previousSnapshot = feed.snapshot;
    feed = {
      ...feed,
      ...patch,
      snapshot: nextSnapshot,
      runs: nextSnapshot?.runs ?? [],
      profiles: nextSnapshot?.profiles ?? [],
      slotBindings: nextSnapshot?.slotBindings ?? EMPTY_SLOT_BINDINGS,
      settings: nextSnapshot?.settings ?? DEFAULT_FACTORY_SETTINGS,
    };
    if (nextSnapshot && nextSnapshot !== previousSnapshot && sessionChannelsByStore.get(storeApi)?.size) {
      const liveIds = new Set(nextSnapshot.runs.map(({ id }) => id));
      const missing = new Set(previousSnapshot?.runs.filter(({ id }) => !liveIds.has(id)).map(({ id }) => id));
      releaseSessionChannels(storeApi, missing);
    }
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

  function applyRun(run: FactoryRun): void {
    removed.delete(run.id);
    if (!recordConfirmedRevision(run)) {
      return;
    }
    const current = confirmedSnapshot;
    if (!current?.runs.some((item) => item.id === run.id)) {
      unconfirmed.add(run.id);
    }
    known.add(run.id);
    const runs = mergeRuns(current?.runs ?? [], [run]);
    confirmedSnapshot = snapshotWithRuns(current, runs);
    publish({
      snapshot: projectSnapshot(confirmedSnapshot),
      lastSyncedAt: new Date().toISOString(),
    });
  }

  function removeRuns(runIds: readonly string[]): void {
    const ids = new Set(runIds.map((id) => id.trim()).filter(Boolean));
    if (ids.size === 0) return;
    releaseSessionChannels(storeApi, ids);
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

  function maybeAutoOpenPanel(run: FactoryRun, settings: FactorySettings): void {
    if (!settings.autoOpenPanel || typeof client.workspaceLayout !== "function") return;
    try {
      openFactoryPanel(client.workspaceLayout(run.workspaceId), run.id);
    } catch {
    }
  }

  function receive(snapshot: FactorySnapshot, live: boolean): void {
    if (initialized && confirmedSnapshot && confirmedSnapshot.hostId !== snapshot.hostId) {
      releaseSessionChannels(storeApi);
      confirmedSnapshot = null;
      known.clear();
      unconfirmed.clear();
      removed.clear();
      revisionFloor.clear();
      optimisticRuns.clear();
      initialized = false;
    }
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

    const runs = mergeRuns(previous, incoming);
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

  function assertWritable(): void {
    if (feed.connectionState === "connected" && feed.error === null) {
      return;
    }
    const message =
      feed.connectionState === "reconnecting"
        ? "软件工厂正在重连，当前为只读状态"
        : feed.error
          ? `软件工厂连接异常，当前为只读状态：${feed.error}`
          : "软件工厂尚未连接到主机";
    publish({ actionError: message });
    throw new Error(message);
  }

  async function runAction<T>(
    runIds: readonly string[],
    fallbackError: string,
    executor: () => Promise<T>,
  ): Promise<T> {
    assertWritable();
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
    buildOptimistic: (base: FactoryRun, nowIso: string) => FactoryRun,
    executor: () => Promise<FactoryRun>,
  ): Promise<FactoryRun> {
    assertWritable();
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
    try {
      return await runAction([runId], fallbackError, async () => {
        const confirmed = await executor();
        clearOptimistic();
        applyRun(confirmed);
        return confirmed;
      });
    } catch (error) {
      if (clearOptimistic()) {
        publish({ snapshot: projectSnapshot(confirmedSnapshot) });
      }
      throw error;
    }
  }

  async function startRun(input: FactoryStartRunInput): Promise<FactoryRun> {
    assertWritable();
    if (feed.actionError !== null) {
      publish({ actionError: null });
    }
    startingCount += 1;
    publishBusyState();
    try {
      const result = await client.rpc(factoryStartRunRpc, input);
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

  async function approvePlan(input: FactoryApprovePlanInput): Promise<FactoryRun> {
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
      async () => (await client.rpc(factoryApprovePlanRpc, input)).run,
    );
  }

  async function revisePlan(input: FactoryRevisePlanInput): Promise<FactoryRun> {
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
      async () => (await client.rpc(factoryRevisePlanRpc, input)).run,
    );
  }

  function assertCurrentAction(input: { runId: string; expectedRevision: number }) {
    if (isRunBusy(input.runId)) throw new Error("任务操作正在处理中，请等待主机回执");
    const current = confirmedSnapshot?.runs.find((run) => run.id === input.runId);
    if (!current || current.revision !== input.expectedRevision) {
      throw new Error("任务版本已变化，请查看最新状态后重试");
    }
  }

  async function acceptRun(input: FactoryAcceptRunInput): Promise<FactoryRun> {
    assertWritable();
    assertCurrentAction(input);
    return runAction([input.runId], "采纳交付失败", async () => {
      const confirmed = (await client.rpc(factoryAcceptRunRpc, input)).run;
      applyRun(confirmed);
      return confirmed;
    });
  }

  async function requestChanges(input: FactoryRequestChangesParams): Promise<FactoryRun> {
    return runAction([input.runId], "提交修改要求失败", async () => {
      const { run } = await client.rpc(factoryRequestChangesRpc, {
        ...input,
        feedback: input.feedback ?? "",
        selectedAdvisories: input.selectedAdvisories ?? [],
      });
      applyRun(run);
      return run;
    });
  }

  async function discardRun(input: FactoryDiscardRunInput): Promise<FactoryRun> {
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
      async () => (await client.rpc(factoryDiscardRunRpc, input)).run,
    );
  }

  async function controlRun(input: FactoryControlRunInput): Promise<FactoryRun> {
    assertWritable();
    assertCurrentAction(input);
    return runAction([input.runId], "控制任务失败", async () => {
      const confirmed = (await client.rpc(factoryControlRunRpc, input)).run;
      applyRun(confirmed);
      return confirmed;
    });
  }

  async function syncPrStatus(input: FactorySyncPrStatusInput): Promise<FactorySyncPrStatusResult> {
    return runAction([input.runId], "刷新 PR 状态失败", async () => {
      const result = await client.rpc(factorySyncPrStatusRpc, input);
      applyRun(result.run);
      return result;
    });
  }

  async function syncRemoteHead(input: FactorySyncRemoteHeadInput): Promise<FactoryRun> {
    assertWritable();
    assertCurrentAction(input);
    return runAction([input.runId], "同步远端 HEAD 失败", async () => {
      const { run } = await client.rpc(factorySyncRemoteHeadRpc, input);
      applyRun(run);
      return run;
    });
  }

  async function closeExternalPr(input: FactoryCloseExternalPrInput): Promise<FactoryRun> {
    assertWritable();
    assertCurrentAction(input);
    return runAction([input.runId], "确认外部 PR 状态失败", async () => {
      const { run } = await client.rpc(factoryCloseExternalPrRpc, input);
      applyRun(run);
      return run;
    });
  }

  async function runChecks(input: FactoryRunChecksInput): Promise<FactoryRunChecksResult> {
    return runAction([input.runId], "执行验证失败", async () => {
      const result = await client.rpc(factoryRunChecksRpc, input);
      applyRun(result.run);
      return result;
    });
  }

  async function inspectRunWorktrees(runIds: readonly string[]): Promise<FactoryRunSafety[]> {
    const items: FactoryRunSafety[] = [];
    for (let offset = 0; offset < runIds.length; offset += 50) {
      const result = await client.rpc(factoryInspectRunWorktreesRpc, { runIds: runIds.slice(offset, offset + 50) });
      items.push(...result.items);
    }
    return items;
  }

  async function discardRuns(input: FactoryDiscardRunsInput): Promise<FactoryDiscardRunsResult> {
    return runAction(input.runIds, "批量放弃失败", async () => {
      const result = await client.rpc(factoryDiscardRunsRpc, input);
      for (const updated of result.runs) applyRun(updated);
      return result;
    });
  }

  async function deleteRuns(input: FactoryDeleteRunsInput): Promise<FactoryDeleteRunsResult> {
    return runAction(input.runIds, "删除任务记录失败", async () => {
      const result = await client.rpc(factoryDeleteRunsRpc, input);
      removeRuns(result.deletedIds);
      return result;
    });
  }

  async function archiveRuns(input: FactoryArchiveRunsInput): Promise<FactoryArchiveRunsResult> {
    const label = input.archived === false ? "恢复归档记录失败" : "归档任务记录失败";
    return runAction(input.runIds, label, async () => {
      const result = await client.rpc(factoryArchiveRunsRpc, input);
      for (const updated of result.runs) {
        applyRun(updated);
      }
      return result;
    });
  }

  async function getDiff(input: FactoryGetDiffInput): Promise<FactoryDiff> {
    return client.rpc(factoryGetDiffRpc, input);
  }

  async function getSessionDetail(input: FactoryGetSessionDetailInput): Promise<FactorySessionDetail> {
    return client.rpc(factoryGetSessionDetailRpc, input);
  }

  async function probeDocker(env: FactoryDockerEnv): Promise<FactoryDockerProbeResult> {
    const res = await client.rpc(factoryProbeDockerRpc, { env });
    return res.result;
  }

  async function deployStaging(
    input: FactoryDeployStagingInput,
  ): Promise<{ run: FactoryRun; deployment: FactoryPreview }> {
    return runAction([input.runId], "发布到 Staging 失败", async () => {
      const result = await client.rpc(factoryDeployStagingRpc, input);
      applyRun(result.run);
      return result;
    });
  }

  async function refresh(): Promise<void> {
    const request = ++refreshId;
    const synced = feed.lastSyncedAt;
    try {
      const snapshot = await client.rpc(factorySnapshotRpc, {});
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
        factoryWatchSubscription,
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

  const actions: FactoryActions = {
    startRun,
    approvePlan,
    revisePlan,
    acceptRun,
    requestChanges,
    discardRun,
    controlRun,
    syncPrStatus,
    syncRemoteHead,
    closeExternalPr,
    runChecks,
    inspectRunWorktrees,
    discardRuns,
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

  let feed: FactoryFeed = {
    ...emptyFeed,
    ...actions,
    isRunBusy,
    applyRun,
    removeRuns,
  };

  const storeApi: FactoryStore = {
    read: () => feed,
    subscribe,
    dispose() {
      dispose();
      releaseSessionChannels(storeApi);
    },
    applyRun,
    removeRuns,
    actions,
  };
  return storeApi;
}

const installations = new WeakMap<PluginClientContext, FactoryStore>();
const StoreContext = createContext<FactoryStore | null>(null);
export const factorySettingsRpc = settingsRpc(factorySettings.id);

export function installationStore(client: PluginClientContext): FactoryStore {
  let store = installations.get(client);
  if (!store) {
    store = createFactoryStore(client);
    installations.set(client, store);
  }
  return store;
}

export function FactoryStoreProvider({
  store,
  children,
}: {
  store: FactoryStore;
  children: ReactNode;
}) {
  return createElement(StoreContext.Provider, { value: store }, children);
}

export function withFactoryStore<Props extends object>(
  client: PluginClientContext,
  Component: ComponentType<Props>,
) {
  const store = installationStore(client);
  return function FactorySurface(props: Props) {
    return createElement(
      StoreContext.Provider,
      { value: store },
      createElement(Component, props),
    );
  };
}

export function connectFactoryStore(client: PluginClientContext): () => void {
  return installationStore(client).subscribe(() => {});
}

export function useFactoryFeed(): FactoryFeed {
  const store = useContext(StoreContext);
  return useSyncExternalStore(
    store?.subscribe ?? subscribeEmpty,
    store?.read ?? readEmpty,
    readEmpty,
  );
}

export function useFactorySnapshot(): FactorySnapshot | null {
  return useFactoryFeed().snapshot;
}

export function useFactoryActions(): FactoryActions {
  return useContext(StoreContext)?.actions ?? emptyActions;
}

export function useWorkspaceFactoryRun(workspaceId: string): FactoryRun | null {
  const feed = useFactoryFeed();
  return pickWorkspaceRun(feed.runs, workspaceId);
}

export function createFactoryClock() {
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

const clock = createFactoryClock();

export function useFactoryClock(running: boolean): number {
  return useSyncExternalStore(
    running ? clock.subscribe : subscribeEmpty,
    clock.read,
    clock.read,
  );
}

export type FactorySessionDetailState = {
  detail: FactorySessionDetail | null;
  loading: boolean;
  error: string | null;
};

export type FactorySessionDetailHandle = FactorySessionDetailState & {
  refresh(): Promise<void>;
};

const EMPTY_SESSION_DETAIL_STATE: FactorySessionDetailState = {
  detail: null,
  loading: false,
  error: null,
};

type SessionDetailChannel = {
  runId: string;
  idleTimer?: ReturnType<typeof setTimeout>;
  state: FactorySessionDetailState;
  listeners: Set<() => void>;
  timer?: ReturnType<typeof setInterval>;
  requestSeq: number;
  pollingRefs: number;
  refresh(silent?: boolean): Promise<void>;
  subscribe(listener: () => void, poll: boolean): () => void;
};

const sessionChannelsByStore = new WeakMap<FactoryStore, Map<string, SessionDetailChannel>>();
const SESSION_POLL_MS = 4_000;

const SESSION_CHANNEL_LIMIT = 32;
const SESSION_IDLE_MS = 60_000;

function releaseSessionChannel(map: Map<string, SessionDetailChannel>, key: string, channel: SessionDetailChannel) {
  if (map.get(key) !== channel) return;
  map.delete(key);
  clearTimeout(channel.idleTimer);
  clearInterval(channel.timer);
  channel.timer = undefined;
  channel.pollingRefs = 0;
  channel.requestSeq++;
  channel.state = EMPTY_SESSION_DETAIL_STATE;
  const listeners = [...channel.listeners];
  channel.listeners.clear();
  for (const listener of listeners) listener();
}

function releaseSessionChannels(store: FactoryStore, runIds?: ReadonlySet<string>) {
  const map = sessionChannelsByStore.get(store);
  if (!map) return;
  for (const [key, channel] of map) {
    if (!runIds || runIds.has(channel.runId)) releaseSessionChannel(map, key, channel);
  }
}

function trimSessionChannels(map: Map<string, SessionDetailChannel>) {
  for (const [key, channel] of map) {
    if (map.size <= SESSION_CHANNEL_LIMIT) break;
    if (channel.listeners.size === 0) releaseSessionChannel(map, key, channel);
  }
}

function getSessionChannel(
  store: FactoryStore,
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
      runId,
      state: EMPTY_SESSION_DETAIL_STATE,
      listeners: new Set<() => void>(),
      requestSeq: 0,
      pollingRefs: 0,
      async refresh(silent = false) {
        if (map.get(key) !== created) return;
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
        clearTimeout(created.idleTimer);
        map.delete(key);
        map.set(key, created);
        trimSessionChannels(map);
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
          if (!created.listeners.delete(notify)) return;
          if (poll) {
            created.pollingRefs = Math.max(0, created.pollingRefs - 1);
            if (created.pollingRefs === 0 && created.timer) {
              clearInterval(created.timer);
              created.timer = undefined;
            }
          }
          if (created.listeners.size === 0) {
            created.idleTimer = setTimeout(() => releaseSessionChannel(map, key, created), SESSION_IDLE_MS);
            trimSessionChannels(map);
          }
        };
      },
    };
    map.set(key, created);
    channel = created;
  }
  return channel;
}

export function useFactorySessionDetail(
  runId: string,
  agentId: string,
  options: { enabled?: boolean; poll?: boolean } = {},
): FactorySessionDetailHandle {
  const store = useContext(StoreContext);
  const enabled = options.enabled ?? true;
  const poll = options.poll ?? false;
  const key = `${runId}:${agentId}`;
  const getChannel = () => store && enabled ? sessionChannelsByStore.get(store)?.get(key) : undefined;
  const subscribe = useMemo(
    () => store && enabled
      ? (listener: () => void) => getSessionChannel(store, runId, agentId).subscribe(listener, poll)
      : subscribeEmpty,
    [store, enabled, runId, agentId, poll],
  );
  const read = () => getChannel()?.state ?? EMPTY_SESSION_DETAIL_STATE;
  const state = useSyncExternalStore(subscribe, read, () => EMPTY_SESSION_DETAIL_STATE);
  return {
    ...state,
    refresh: () => getChannel()?.refresh(false) ?? Promise.resolve(),
  };
}
