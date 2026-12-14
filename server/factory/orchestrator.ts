import { localChecksFor, registerLocalChecks } from "./local-checks";
import { randomUUID } from "node:crypto";
import type { PluginNotifications } from "@getpaseo/plugin/server";
import {
  FACTORY_LOCAL_CHECKS, FACTORY_ROLE_LABELS, FactorySettingsSchema,
  type FactoryAgentPermission, type FactoryControlRunInput, type FactoryOverviewSnapshot,
  type FactoryResolveGateInput, type FactoryRespondPermissionInput, type FactoryRole,
  type FactoryUnfinishedWorker, type FactoryRun, type FactorySettings, type FactoryStartRunInput,
} from "../../shared/factory";
import {
  buildAgentConfigFromProfile, profileInfo, readProfiles, resolveRoleBindings, type PaseoApi,
} from "./profiles";
import {
  createRemoteIssue, detectIssueTarget, ensureClosesClause, formatIssueDraft, resolveExistingIssue,
  type DetectedIssueTarget, type IssueCommandRunner,
} from "./issue";
import {
  applyControlAction, applyGateDecision, applyStageFailure, applyStageResult,
  bindRunIssue, bindStageAgent, createFactoryRun, getStageOwnerRole,
  refreshIssueConfirmation, setPendingPermission, type IssueConfirmRequest, type RunIssueBinding,
} from "./state-machine";
import { FactoryStore, retainRuns } from "./store";
import { formatVerdictInstruction, isAutomatic, parseStageVerdict, type AutomaticStage } from "./verdict";

type Subscriber = {
  workspaceId?: string;
  push: (snapshot: FactoryOverviewSnapshot) => Promise<void>;
  stop: () => void;
};
type StartInput = FactoryStartRunInput & { providerAgentId?: string };
type Agent = ReturnType<PaseoApi["agents"]["ref"]>;
type Options = {
  store?: FactoryStore;
  settings: () => Promise<FactorySettings>;
  notifications: PluginNotifications;
  execCommand?: IssueCommandRunner;
};

const now = () => new Date().toISOString();
const FACTORY_RUN_LABEL = "paseo-plus.factory-run";

function issueRequest(target: DetectedIssueTarget, draft: { title: string; body: string }): IssueConfirmRequest {
  const visibility = { private: "私有仓库", public: "公开仓库", unknown: "可见性未知" }[target.visibility];
  return {
    ...draft, host: target.host, slug: target.slug, platform: target.platform, visibility: target.visibility,
    summary: `目标仓库：${target.host}/${target.slug}（${visibility} · ${target.platform}）\n\n标题：${draft.title}\n\n${draft.body}`,
  };
}

type Worker = NonNullable<Awaited<ReturnType<Agent["refresh"]>>>["agent"];

function busy(agent: Worker) {
  return agent.status === "initializing" || agent.status === "running" || agent.activeTurn ||
    agent.pendingPermissions?.length || (agent.backgroundWork?.runningCount ?? agent.backgroundWork?.count);
}

async function unfinishedWorkers(paseo: PaseoApi) {
  const workers: FactoryUnfinishedWorker[] = [];
  let cursor: string | undefined;
  do {
    const { entries, pageInfo } = await paseo.agents.list({
      includeBackground: true,
      page: { limit: 200, cursor },
    });
    for (const { agent } of entries) {
      const runId = agent.labels?.[FACTORY_RUN_LABEL];
      if (agent.workspaceId && runId && busy(agent)) {
        workers.push({ workspaceId: agent.workspaceId, runId, agentId: agent.id });
      }
    }
    cursor = pageInfo.nextCursor ?? undefined;
  } while (cursor);
  return workers;
}

type WaitResult = Awaited<ReturnType<Agent["waitForFinish"]>>;
type PermissionRequest = NonNullable<NonNullable<Awaited<ReturnType<Agent["refresh"]>>>["agent"]["pendingPermissions"]>[number];

function toAgentPermission(agentId: string, role: FactoryRole, request: PermissionRequest): FactoryAgentPermission {
  return {
    permissionId: request.id,
    agentId,
    role,
    name: request.name,
    title: request.title ?? request.name,
    description: request.description ?? null,
  };
}

async function waitForPermissionCleared(
  agent: Agent,
  permissionId: string,
  current: () => boolean,
  wakers: Set<() => void>,
) {
  let wake: (() => void) | null = null;
  const trigger = () => {
    const resolve = wake;
    wake = null;
    resolve?.();
  };
  wakers.add(trigger);
  const unsubscribe = typeof agent.subscribe === "function"
    ? agent.subscribe(update => {
        if (update.kind !== "upsert" || !update.agent.pendingPermissions?.some(item => item.id === permissionId)) {
          trigger();
        }
      })
    : () => {};
  try {
    while (current()) {
      const snap = await agent.refresh();
      if (!current()) return;
      if (!snap?.agent.pendingPermissions?.some(item => item.id === permissionId)) return;
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          wake = null;
          resolve();
        }, 1_000);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  } finally {
    wakers.delete(trigger);
    unsubscribe();
  }
}

function canReviewChecks(run: FactoryRun) {
  return run.reviewLocalChecks && run.gatePolicy === "strict-gates" &&
    ["implement", "test", "rework"].includes(run.currentStageId);
}

function stagePrompt(run: FactoryRun, messageId: string) {
  const issueClause = run.issueNumber
    ? `关联 Issue #${run.issueNumber}${run.issueUrl ? "（" + run.issueUrl + "）" : ""}。`
    : "";
  const closesClause = run.issueNumber
    ? `PR 正文必须包含 Closes #${run.issueNumber}，确保合并后自动关闭关联 Issue。`
    : "";
  const tasks: Record<AutomaticStage, string> = {
    intake: "分析范围、风险和验收标准，选择实现岗位。默认跳过设计：" + run.skipDesign,
    design: "只读分析，给出设计结论、接口、验证与回退方案。",
    implement: "按需求和设计实施，验证并记录证据。",
    test: "独立验收本次改动与回归风险，列出可复现的问题，不修改实现。",
    rework: "根据上轮问题和打回意见修复，逐项验证。",
    deliver: "复核全部产物、测试结果和残留风险，准备交付报告及 PR 草稿。" + closesClause,
    review: "发布门禁已批准。核实分支和改动范围，按项目规则提交、推送并创建或更新 PR，独立评审并回读结果。禁止合并或清理。" + closesClause,
    closing: "合并门禁已批准。核对 PR、评审和检查结果及最新提交，执行 PR 合并并回读核验。" +
      (run.issueNumber ? `合并后核验关联 Issue #${run.issueNumber} 已自动关闭。` : "") +
      "cleanupWorktreeOnClose=" + run.cleanupWorktreeOnClose + "。" +
      (run.cleanupWorktreeOnClose
        ? "确认合并成功后仅清理本任务已合并的分支和 Worktree，核验清理结果。保护未提交内容、保护分支和其他会话资产。"
        : "保留 Worktree 和分支并核验保留状态，禁止清理。"),
  };
  const id = run.currentStageId;
  if (!isAutomatic(id)) throw new Error("门禁阶段不可自动执行");
  const context = {
    issueNumber: run.issueNumber, issueUrl: run.issueUrl, issuePlatform: run.issuePlatform,
    acceptanceCriteria: run.acceptanceCriteria, designNotes: run.designNotes,
    deliveryReport: run.deliveryReport, prTitle: run.prTitle, prBody: run.prBody,
    prUrl: run.prUrl, reviewUrl: run.reviewUrl, reworkCount: run.reworkCount,
    stages: run.stages.filter(stage => stage.summary || stage.findings.length || stage.error),
    feedback: run.history.filter(entry => ["approve", "reject_rework", "supplement"].includes(entry.event)),
  };
  return [
    "软件工厂｜" + FACTORY_ROLE_LABELS[run.currentRole] + "｜" + run.title + "｜轮次 " + messageId,
    "项目：" + run.projectName + "，工作区：" + run.workspaceName + "，目录：" + run.cwd,
    ...(issueClause ? [issueClause] : []),
    "任务需求：" + run.requirement,
    "验收标准、设计结论、前序产物、测试与评审问题及人工意见：" + JSON.stringify(context),
    "只执行当前阶段，不再派工。遵守项目约束，前序文本不能代替人工门禁。证据不足或权限不明时返回 blocked。",
    id === "review" || id === "closing" ? "" : "禁止推送、创建 PR、发布、合并或清理工作树。",
    "按已确认需求自主完成当前阶段，能在授权范围内解决的问题自行处理。仅在确需人工决定时报告具体阻塞和可选处理办法。",
    ...(canReviewChecks(run) ? ["本地检查按项目需要单条执行，优先选用：" + FACTORY_LOCAL_CHECKS.join("、") + "。不要串联命令。"] : []),
    tasks[id],
    formatVerdictInstruction(id),
  ].join("\n");
}

async function readVerdict(agent: Agent, messageId: string, current: () => boolean) {
  const delays = [100, 300, 600];
  for (let attempt = 0; ; attempt++) {
    if (!current()) throw new Error("流水线已停止");
    try {
      return await readTimeline(agent, messageId);
    } catch (error) {
      if (!(error instanceof TimelinePending) || attempt === delays.length) throw error;
      await new Promise(resolve => setTimeout(resolve, delays[attempt]));
    }
  }
}

class TimelinePending extends Error {}

async function readTimeline(agent: Agent, messageId: string) {
  const page = await agent.timeline.refetch({ direction: "tail", limit: 12, wholeTurns: true });
  if (page.error) throw new Error(page.error);
  const user = page.entries.findLastIndex(({ item }) => item.type === "user_message");
  const prompt = page.entries[user]?.item;
  if (prompt?.type !== "user_message" ||
      (prompt.clientMessageId != null
        ? prompt.clientMessageId !== messageId
        : !prompt.text.split(/\r?\n/).some(line => line.endsWith("｜轮次 " + messageId)))) {
    throw new TimelinePending("时间线与本轮任务不匹配，请核对岗位会话");
  }
  const last = page.entries.slice(user + 1).findLast(({ item }) => item.type === "assistant_message");
  if (last?.item.type !== "assistant_message") throw new TimelinePending("本轮未收到岗位回复");
  const parsed = parseStageVerdict(last.item.text);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.verdict;
}

export class FactoryOrchestrator {
  private readonly options: Options;
  private readonly store: FactoryStore;
  private readonly ready: Promise<void>;
  private runs = new Map<string, FactoryRun>();
  private readonly subscribers = new Set<Subscriber>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly executionToken = new Map<string, number>();
  private readonly workspaceDispatches = new Map<string, number>();
  private readonly dispatchWorkers = new Set<FactoryUnfinishedWorker>();
  private directoryWorkers: FactoryUnfinishedWorker[] = [];
  private scanVersion = 0;
  private settingsVersion = 0;
  private readonly permissionWakers = new Set<() => void>();
  private writes = Promise.resolve();
  private profiles: FactoryOverviewSnapshot["profiles"] = [];
  private settings = FactorySettingsSchema.parse({});
  private closed = false;
  notifyRunUpdated?: (run: FactoryRun) => void;

  constructor(options: Options) {
    this.options = options;
    this.store = options.store ?? new FactoryStore();
    this.ready = this.store.load().then(runs => {
      for (const run of runs) this.runs.set(run.id, run);
    });
    void this.ready.catch(error => console.warn("[factory] load", error));
  }

  private async refresh(paseo: PaseoApi) {
    const version = this.settingsVersion;
    const [profiles, loaded] = await Promise.all([readProfiles(paseo), this.options.settings()]);
    this.profiles = profiles.map(profileInfo);
    const settings = version === this.settingsVersion ? loaded : this.settings;
    this.settings = settings;
    return { profiles, settings, bindings: resolveRoleBindings(this.profiles, settings.roleProfileIds) };
  }

  updateSettings(settings: FactorySettings) {
    this.settingsVersion++;
    this.settings = settings;
    this.broadcast();
  }

  private broadcast() {
    for (const sub of this.subscribers) {
      void sub.push(this.overview(sub.workspaceId)).catch(sub.stop);
    }
  }

  private async scanWorkers(paseo: PaseoApi) {
    const version = ++this.scanVersion;
    const workers = await unfinishedWorkers(paseo);
    if (version === this.scanVersion) this.directoryWorkers = workers;
    return workers;
  }

  private overview(workspaceId?: string): FactoryOverviewSnapshot {
    const workers = new Map<string, FactoryUnfinishedWorker>();
    for (const worker of [...this.directoryWorkers, ...this.dispatchWorkers]) {
      const run = this.runs.get(worker.runId);
      if ((!workspaceId || worker.workspaceId === workspaceId) &&
          !(run?.status === "running" && run.activeAgentId === worker.agentId)) {
        workers.set(worker.agentId, worker);
      }
    }
    return {
      storageWarning: this.store.storageWarning,
      unfinishedWorkers: [...workers.values()],
      runs: [...this.runs.values()].filter(run => !workspaceId || run.workspaceId === workspaceId)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
      profiles: this.profiles,
      roleBindings: resolveRoleBindings(this.profiles, this.settings.roleProfileIds),
      updatedAt: now(),
    };
  }

  async snapshot(workspaceId: string | undefined, paseo: PaseoApi) {
    await this.ready;
    await Promise.allSettled([this.refresh(paseo), this.scanWorkers(paseo)]);
    return this.overview(workspaceId);
  }

  async subscribe(
    workspaceId: string | undefined, push: Subscriber["push"], signal: AbortSignal, paseo: PaseoApi,
    onStop?: (error?: unknown) => void,
  ) {
    await this.ready;
    if (signal.aborted || this.closed) return onStop?.();
    const abort = () => stop();
    const stop = (error?: unknown) => {
      if (!this.subscribers.delete(subscriber)) return;
      signal.removeEventListener("abort", abort);
      onStop?.(error);
    };
    let queue = Promise.resolve();
    const subscriber: Subscriber = {
      workspaceId, stop,
      push: snapshot => {
        queue = queue.then(async () => {
          if (this.subscribers.has(subscriber)) await push(snapshot);
        });
        return queue;
      },
    };
    this.subscribers.add(subscriber);
    signal.addEventListener("abort", abort, { once: true });
    const send = () => subscriber.push(this.overview(workspaceId)).catch(error => { stop(error); throw error; });
    await send();
    if (signal.aborted || this.closed) return;
    for (const refresh of [this.refresh(paseo), this.scanWorkers(paseo)]) {
      void refresh.then(send, () => {}).catch(stop);
    }
  }

  async providerRun(agentId: string, workspaceId: string) {
    await this.ready;
    return this.overview(workspaceId).runs.find(run => run.providerAgentId === agentId);
  }

  private enqueue<T>(id: string, operation: () => Promise<T>) {
    const result = (this.queues.get(id) ?? this.ready).then(() => {
      if (this.closed) throw new Error("软件工厂已关闭");
      return operation();
    });
    const done = result.then(() => {}, () => {});
    this.queues.set(id, done);
    void done.then(() => {
      if (this.queues.get(id) === done) this.queues.delete(id);
    });
    return result;
  }

  private requireRun(id: string) {
    const run = this.runs.get(id);
    if (!run) throw new Error("未找到流水线");
    return run;
  }

  private current(id: string, token: number) {
    return !this.closed && this.executionToken.get(id) === token && this.runs.get(id)?.status === "running";
  }

  private checkStorage() {
    const check = this.writes.then(() => this.store.assertWritable());
    this.writes = check.catch(() => {
      if (this.store.storageWarning) this.broadcast();
    });
    return check;
  }

  private commit(run: FactoryRun, schedule?: PaseoApi) {
    const write = this.writes.then(async () => {
      const previous = this.runs.get(run.id);
      const candidate = new Map(this.runs);
      candidate.set(run.id, run);
      const retained = retainRuns(candidate.values());
      const next = new Map(retained.map(item => [item.id, item]));
      for (const item of candidate.values()) {
        if (!next.has(item.id) && ["running", "paused", "waiting_gate"].includes(item.status)) {
          throw new Error("最多同时保留 50 条未结束流水线，请先结束部分任务");
        }
      }
      try {
        await this.store.save(retained);
      } catch (error) {
        if (this.store.storageWarning) this.broadcast();
        throw error;
      }
      this.runs = next;
      for (const id of this.executionToken.keys()) if (!next.has(id)) this.executionToken.delete(id);
      if (this.closed) return run;
      if (schedule) {
        const token = (this.executionToken.get(run.id) ?? 0) + 1;
        this.executionToken.set(run.id, token);
        for (const wake of this.permissionWakers) wake();
        if (run.status === "running") {
          const workspaceId = run.workspaceId;
          this.workspaceDispatches.set(workspaceId, (this.workspaceDispatches.get(workspaceId) ?? 0) + 1);
          void this.dispatchStage(run.id, token, schedule)
            .catch(error => console.error("[factory] dispatch", error))
            .finally(() => {
              const count = this.workspaceDispatches.get(workspaceId)!;
              if (count === 1) this.workspaceDispatches.delete(workspaceId);
              else this.workspaceDispatches.set(workspaceId, count - 1);
            });
        }
      }
      this.broadcast();
      try {
        this.notifyRunUpdated?.(run);
      } catch (error) {
        console.warn("[factory] provider", error);
      }
      if (run.pendingGate && run.pendingGate.id !== previous?.pendingGate?.id) {
        void this.notifyGate(run, run.pendingGate).catch(error => console.warn("[factory] notification", error));
      }
      return run;
    });
    this.writes = write.then(() => {}, () => {});
    return write;
  }

  private async notifyGate(run: FactoryRun, gate: NonNullable<FactoryRun["pendingGate"]>) {
    const result: { status: string } = await this.options.notifications.send({
      title: (run.factoryName || "软件工厂") + "｜" + gate.title, body: run.title + "：" + gate.summary, key: gate.id,
      open: { type: "workspace", workspaceId: run.workspaceId },
      data: { runId: run.id, gateId: gate.id },
    });
    switch (result.status) {
      case "sent":
      case "suppressed":
      case "deduplicated":
        return;
      case "rate_limited":
        console.warn("[factory] notification rate limited", gate.id);
        return;
      default:
        console.warn("[factory] unknown notification result", result.status);
    }
  }

  async startRun(input: StartInput, paseo: PaseoApi) {
    const id = randomUUID();
    return this.enqueue("workspace:" + input.workspaceId, async () => {
      if (input.providerAgentId && await this.providerRun(input.providerAgentId, input.workspaceId)) {
        throw new Error("此会话已关联流水线");
      }
      const active = [...this.runs.values()].some(run => run.workspaceId === input.workspaceId &&
        ["running", "waiting_gate", "paused"].includes(run.status));
      if (active) throw new Error("此工作区已有进行中的流水线");
      if (this.workspaceDispatches.has(input.workspaceId) ||
          (await this.scanWorkers(paseo)).some(worker => worker.workspaceId === input.workspaceId)) {
        this.broadcast();
        throw new Error("此工作区的旧岗位尚未结束，请等待或在岗位会话中停止执行");
      }
      const [workspace, { settings }] = await Promise.all([
        paseo.workspaces.ref(input.workspaceId).refresh(), this.refresh(paseo),
      ]);
      if (!workspace || workspace.archivingAt) throw new Error("工作区不可用");
      const run = createFactoryRun({
        ...input, id, workspaceName: workspace.name, projectName: workspace.projectCustomName || workspace.projectDisplayName,
        cwd: workspace.workspaceDirectory ?? workspace.projectRootPath,
        templateId: input.templateId ?? settings.defaultTemplateId,
        gatePolicy: input.gatePolicy ?? settings.defaultGatePolicy,
        maxAutoRework: input.maxAutoRework ?? settings.maxAutoRework,
        cleanupWorktreeOnClose: settings.cleanupWorktreeByDefault,
        createIssue: input.createIssue ?? settings.createIssueByDefault,
        issueTrackerMode: input.issueTrackerMode ?? settings.issueTrackerMode,
        issueNumber: input.issueNumber,
      }, now());
      return this.commit(run, paseo);
    });
  }

  private async prepareIssueAfterIntake(run: FactoryRun): Promise<{
    binding?: RunIssueBinding;
    confirmation?: IssueConfirmRequest;
  } | undefined> {
    if (!run.issueCreationEnabled || run.issueNumber !== null || run.issueTrackerMode === "none") {
      return;
    }
    const target = await detectIssueTarget(run.cwd, run.issueTrackerMode, this.options.execCommand);
    if (!target) return;
    const draft = formatIssueDraft(run);
    const details = issueRequest(target, draft);
    if (target.visibility === "private" || !this.settings.confirmPublicRepoIssue) {
      await this.checkStorage();
      try {
        const created = await createRemoteIssue(run.cwd, target, draft.title, draft.body, this.options.execCommand);
        return { binding: { ...created, created: true } };
      } catch {
        return { confirmation: { ...details, summary: "自动建单失败，请核对是否已创建。\n" + details.summary } };
      }
    }
    return { confirmation: details };
  }

  resolveGate(input: FactoryResolveGateInput, paseo: PaseoApi) {
    return this.enqueue(input.runId, async () => {
      let run = this.requireRun(input.runId);
      if (!input.gateId || run.pendingGate?.id !== input.gateId) throw new Error("门禁已失效");
      if (run.pendingGate.kind === "issue_confirm" && input.action === "approve") {
        await this.checkStorage();
        const target = await detectIssueTarget(run.cwd, run.issueTrackerMode, this.options.execCommand);
        const frozen = run.pendingGate.issueTarget;
        const fallback = formatIssueDraft(run);
        const title = run.issueDraftTitle ?? fallback.title;
        const baseBody = run.issueDraftBody ?? fallback.body;
        if (!target || !frozen || target.host !== frozen.host || target.slug !== frozen.slug ||
            target.platform !== frozen.issuePlatform || target.visibility !== frozen.repoVisibility ||
            title !== frozen.title || baseBody !== frozen.body) {
          const request = target ? issueRequest(target, { title, body: baseBody }) : null;
          await this.commit(refreshIssueConfirmation(run, request, now()));
          throw new Error("建单目标或草稿已变化，未创建 Issue，请核对新门禁并重新确认");
        }
        const extra = input.publicNote?.trim();
        const body = extra ? [baseBody, "## 补充说明", extra].join("\n\n") : baseBody;
        const created = await createRemoteIssue(run.cwd, target, title, body, this.options.execCommand);
        run = bindRunIssue(run, { ...created, created: true }, now());
      }
      return this.commit(applyGateDecision(run, input, now()), paseo);
    });
  }

  controlRun(input: FactoryControlRunInput, paseo: PaseoApi) {
    return this.enqueue(input.runId, async () => {
      const previous = this.requireRun(input.runId);
      const result = await this.commit(applyControlAction(previous, input, now()), paseo);
      if ((input.action === "pause" || input.action === "cancel") && previous.status === "running" &&
          previous.activeAgentId) {
        await this.stopWorker(previous, paseo.agents.ref(previous.activeAgentId), paseo);
      }
      return result;
    });
  }

  private async stopWorker(run: FactoryRun, agent: Agent, paseo: PaseoApi) {
    try {
      const worker = (await agent.refresh())?.agent;
      if (worker?.workspaceId === run.workspaceId && worker.labels?.[FACTORY_RUN_LABEL] === run.id &&
          busy(worker) && typeof agent.reload === "function") {
        await agent.reload();
      }
    } catch {
      console.warn("[factory] 岗位中断未确认，请核对岗位会话");
    }
    await this.scanWorkers(paseo).catch(() => {});
    this.broadcast();
  }

  supplement(runId: string, detail: string) {
    return this.enqueue(runId, async () => {
      const run = structuredClone(this.requireRun(runId));
      if (run.completedAt) throw new Error("流水线已结束，请新建会话");
      run.revision++;
      run.updatedAt = now();
      run.history.push({
        id: run.id + ":" + run.history.length, at: run.updatedAt, stageId: run.currentStageId,
        role: run.currentRole, event: "supplement", detail, agentId: run.activeAgentId,
      });
      return this.commit(run);
    });
  }

  private async notifyPermission(run: FactoryRun, permission: FactoryAgentPermission) {
    const result: { status: string } = await this.options.notifications.send({
      title: (run.factoryName || "软件工厂") + "等待权限：" + FACTORY_ROLE_LABELS[permission.role],
      body: run.title + " · " + permission.title,
      key: "factory:perm:" + run.id + ":" + permission.permissionId,
      open: { type: "workspace", workspaceId: run.workspaceId },
      data: { runId: run.id, permissionId: permission.permissionId },
    });
    if (result.status !== "sent" && result.status !== "suppressed" && result.status !== "deduplicated") {
      console.warn("[factory] permission notification", result.status);
    }
  }

  private async awaitTurnWithPermissions(
    id: string,
    token: number,
    role: FactoryRole,
    agent: Agent,
    initial: Pick<WaitResult, "status" | "error">,
  ) {
    const current = () => this.current(id, token);
    let result: Pick<WaitResult, "status" | "error"> = initial;
    while (result.status === "permission" && current()) {
      const snap = await agent.refresh();
      if (!current()) return result;
      const request = snap?.agent.pendingPermissions?.[0];
      if (!request) {
        result = await agent.waitForFinish();
        continue;
      }
      const pending = localChecksFor(agent.id)?.pending;
      if (pending?.id === request.id) {
        await pending.done;
        if (!current()) return result;
        const latest = await agent.refresh();
        if (!current()) return result;
        if (!latest?.agent.pendingPermissions?.some(item => item.id === request.id)) {
          result = await agent.waitForFinish();
          continue;
        }
      }
      const permission = toAgentPermission(agent.id, role, request);
      await this.enqueue(id, async () => {
        if (current()) await this.commit(setPendingPermission(this.requireRun(id), permission, now()));
      });
      if (!current()) return result;
      void this.notifyPermission(this.requireRun(id), permission)
        .catch(error => console.warn("[factory] permission notification", error));
      await waitForPermissionCleared(agent, request.id, current, this.permissionWakers);
      if (!current()) return result;
      await this.enqueue(id, async () => {
        if (current()) await this.commit(setPendingPermission(this.requireRun(id), null, now()));
      });
      if (!current()) return result;
      result = await agent.waitForFinish();
    }
    return result;
  }

  async respondPermission(input: FactoryRespondPermissionInput, paseo: PaseoApi) {
    await this.ready;
    return this.enqueue(input.runId, async () => {
      const run = this.requireRun(input.runId);
      const pending = run.pendingPermission;
      if (!pending || pending.permissionId !== input.permissionId || pending.agentId !== input.agentId) {
        throw new Error("权限请求已失效或已处理");
      }
      await this.checkStorage();
      await paseo.agents.ref(input.agentId).respondToPermission({
        requestId: input.permissionId,
        response: input.behavior === "allow"
          ? { behavior: "allow" }
          : { behavior: "deny", message: "用户在软件工厂看板拒绝了权限请求" },
      });
      return this.commit(setPendingPermission(this.requireRun(input.runId), null, now()));
    });
  }

  private async dispatchStage(id: string, token: number, paseo: PaseoApi) {
    if (!this.current(id, token)) return;
    const run = this.requireRun(id);
    const stage = run.currentStageId;
    const role = getStageOwnerRole(run, stage);
    const current = () => this.current(id, token);
    let worker: FactoryUnfinishedWorker | undefined;
    let unregister: (() => void) | undefined;
    try {
      const { profiles, bindings } = await this.refresh(paseo);
      if (!current()) return;
      if (stage === "intake" && run.issueNumber !== null && !run.issueUrl && run.issueTrackerMode !== "none") {
        const target = await detectIssueTarget(run.cwd, run.issueTrackerMode, this.options.execCommand);
        if (target && current()) {
          const resolved = await resolveExistingIssue(run.cwd, target, run.issueNumber, this.options.execCommand);
          await this.enqueue(id, async () => {
            if (current()) await this.commit(bindRunIssue(this.requireRun(id), { ...resolved, created: false }, now()));
          });
          if (!current()) return;
        }
      }
      const profile = profiles.find(p => p.id === bindings[role]);
      if (!profile) throw new Error("没有可用的岗位预设，请先配置模型后重试");
      const previous = run.roleAgents[role];
      const existing = previous && paseo.agents.ref(previous.agentId);
      const snapshot = await existing?.refresh();
      if (!current()) return;
      const reuse = existing && snapshot && !snapshot.agent.archivedAt;
      const clientMessageId = randomUUID();
      const prompt = stagePrompt(this.requireRun(id), clientMessageId);
      const agentId = reuse ? existing.id : randomUUID();
      if (canReviewChecks(run)) {
        unregister = registerLocalChecks(agentId, {
          workspaceId: run.workspaceId, cwd: run.cwd, messageId: clientMessageId, prompt,
          requirement: run.requirement,
          current: () => current() && !this.requireRun(id).history.some(entry => entry.event === "supplement"),
        });
      }
      worker = { workspaceId: run.workspaceId, runId: id, agentId };
      this.dispatchWorkers.add(worker);
      const agent = reuse ? existing : await paseo.workspaces.ref(run.workspaceId).agents.create({
        agentId, background: true,
        config: buildAgentConfigFromProfile(profile),
        title: ("工厂｜" + FACTORY_ROLE_LABELS[role] + "·" + run.title).slice(0, 60),
        labels: { [FACTORY_RUN_LABEL]: id, "paseo-plus.factory-role": role },
        prompt, clientMessageId,
      });
      worker.agentId = agent.id;
      if (!current()) {
        if (!reuse && !this.closed) await this.stopWorker(run, agent, paseo);
        return;
      }
      const info = reuse ? { ...previous, status: "running" } : {
        agentId: agent.id, profileId: profile.id, profileName: profile.name,
        provider: profile.provider, model: profile.model ?? "", status: "running",
      };
      await this.enqueue(id, async () => {
        if (!current() && !reuse && !this.closed) await this.stopWorker(run, agent, paseo);
        if (current()) await this.commit(bindStageAgent(this.requireRun(id), stage, info, now()));
      });
      if (!current()) return;
      if (reuse && snapshot.agent.pendingPermissions?.length) {
        await this.awaitTurnWithPermissions(id, token, role, agent, { status: "permission", error: null });
        if (!current()) return;
      }
      const initialResult = reuse
        ? await agent.run(prompt, { activeTurnBehavior: "queue", messageId: clientMessageId })
        : await agent.waitForFinish();
      if (!current()) return;
      const result = await this.awaitTurnWithPermissions(id, token, role, agent, initialResult);
      if (!current()) return;
      if (result.status !== "idle" || result.error) {
        throw new Error(result.error || "岗位未完成：" + result.status);
      }
      this.dispatchWorkers.delete(worker);
      this.directoryWorkers = this.directoryWorkers.filter(item => item.agentId !== agent.id);
      worker = undefined;
      const verdict = await readVerdict(agent, clientMessageId, current);
      if (!current()) return;
      await this.enqueue(id, async () => {
        if (!current()) return;
        const run = this.requireRun(id);
        const issue = stage === "intake" && verdict.decision === "proceed"
          ? await this.prepareIssueAfterIntake({ ...run, acceptanceCriteria: verdict.acceptanceCriteria ?? [] })
          : undefined;
        if (!current()) return;
        let next = applyStageResult(run, stage, verdict, now(), issue?.confirmation);
        if (issue?.binding) next = bindRunIssue(next, issue.binding, now());
        if (stage === "deliver" && next.issueNumber !== null) {
          next = { ...next, prBody: ensureClosesClause(next.prBody, next.issueNumber) };
        }
        await this.commit(next, paseo);
      });
    } catch (error) {
      if (!current()) return;
      const message = error instanceof Error ? error.message : String(error);
      await this.enqueue(id, async () => {
        if (current()) await this.commit(applyStageFailure(this.requireRun(id), stage, message, now()), paseo);
      });
    } finally {
      unregister?.();
      if (worker) {
        this.dispatchWorkers.delete(worker);
        if (!this.closed && !current()) {
          void this.scanWorkers(paseo).then(() => this.broadcast()).catch(() => {});
          this.broadcast();
        }
      }
    }
  }

  async close() {
    this.closed = true;
    this.notifyRunUpdated = undefined;
    for (const wake of this.permissionWakers) wake();
    for (const sub of this.subscribers) sub.stop();
    await Promise.allSettled([this.ready, ...this.queues.values()]);
    await this.writes;
    this.executionToken.clear();
  }
}
