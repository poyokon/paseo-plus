import { randomUUID } from "node:crypto";
import type { PluginNotificationSendInput, PluginNotifications } from "@getpaseo/plugin/server";
import {
  DEFAULT_FACTORY_V2_SETTINGS,
  FACTORY_V2_DOCKER_MODE_LABELS,
  FACTORY_V2_RUN_LABEL,
  FACTORY_V2_SLOT_LABEL,
  FACTORY_V2_SLOT_LABELS,
  FactoryRunV2Schema,
  FactoryV2SnapshotSchema,
  isFactoryV2TerminalPhase,
  resolveDockerEnvByRoleV2,
  type FactoryRunV2,
  type FactoryV2AcceptRunInput,
  type FactoryV2ApprovePlanInput,
  type FactoryV2ArchiveRunsInput,
  type FactoryV2CheckRun,
  type FactoryV2ControlRunInput,
  type FactoryV2DeleteRunsInput,
  type FactoryV2DeployStagingInput,
  type FactoryV2Diff,
  type FactoryV2DiffStats,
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
  type FactoryV2SnapshotInput,
  type FactoryV2StartRunInput,
  type FactoryV2WatchInput,
} from "../../shared/factory-v2";
import {
  checkPrCiStatus,
  deliverRun,
  discardDelivery,
  mergePrAndCleanup,
  openOrUpdatePr,
  resolveProjectRepoRoot,
  type DeliveryCommandRunner,
} from "./delivery";
import { HostChecksManager } from "./host-checks";
import {
  buildSlotAgentConfig,
  readV2Profiles,
  resolveSlotBindings,
  resolveSlotProfile,
  toV2ProfileInfo,
  type PaseoApi,
} from "./profiles";
import { fetchRunSessionDetail } from "./session-detail";
import {
  approvePlan as applyApprovePlan,
  attachWorktree,
  bindSlotAgent,
  completeDelivery,
  createRunV2,
  discardRun as applyDiscardRun,
  failRun,
  markInterrupted,
  pauseRun,
  recordBuild,
  recordCheckRun,
  recordDiffStats,
  recordPlan,
  recordPrOpened,
  recordPreview,
  recordProgress,
  recordReview,
  recordStagingDeployment,
  requestChangesFromReview,
  requeueForCiFailure,
  resumeRun,
  retryRun,
  revisePlan as applyRevisePlan,
} from "./state-machine";
import { FactoryV2Store, retainRunsV2 } from "./store";
import {
  FACTORY_V2_TOOL_NAMES,
  type FactoryV2RunChecksInput as ToolRunChecksInput,
  type FactoryV2RunChecksResult,
  type FactoryV2SubmitBuildInput,
  type FactoryV2SubmitPlanInput,
  type FactoryV2SubmitReviewInput,
  type FactoryV2ToolAck,
  type FactoryV2ToolHandlers,
  type FactoryV2ToolName,
} from "./tools";
import {
  detectVerificationCommands,
  prepareInvestigationWorkspace,
  prepareProjectWorktree,
} from "./workspace-prep";

type AgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
type AgentSnapshot = NonNullable<Awaited<ReturnType<AgentHandle["refresh"]>>>["agent"];
type TurnOutcome = { status: "idle" | "error"; error: string | null };

type WorktreeMeta = {
  projectCwd: string;
  isGitRepo: boolean;
  baseBranch?: string;
  ownershipToken: string | null;
  detectedCommands: string[];
};

type Subscriber = {
  filter: FactoryV2WatchInput;
  push: (snapshot: FactoryV2Snapshot) => Promise<void>;
  stop: () => void;
};

type SubmissionTracker = {
  slot: FactoryV2Slot;
  expectedTool: FactoryV2ToolName;
  received: boolean;
};

export type FactoryV2RunnerOptions = {
  settings: () => Promise<FactoryV2Settings>;
  notifications?: PluginNotifications;
  store?: FactoryV2Store;
  hostChecks?: HostChecksManager;
  prepareInvestigation?: typeof prepareInvestigationWorkspace;
  prepareWorktree?: typeof prepareProjectWorktree;
  deliver?: typeof deliverRun;
  discard?: typeof discardDelivery;
  openOrUpdatePr?: typeof openOrUpdatePr;
  checkPrCiStatus?: typeof checkPrCiStatus;
  mergePrAndCleanup?: typeof mergePrAndCleanup;
  ciPollIntervalMs?: number;
  ciPollMaxAttempts?: number;
  detectCommands?: typeof detectVerificationCommands;
  now?: () => string;
  exec?: DeliveryCommandRunner;
  turnTimeoutMs?: number;
};

const DEFAULT_CI_POLL_INTERVAL_MS = 15_000;
const DEFAULT_CI_POLL_MAX_ATTEMPTS = 40;

const DEFAULT_TURN_TIMEOUT_MS = 15 * 60_000;

function isAgentBusy(agent: AgentSnapshot): boolean {
  return Boolean(
    agent.status === "initializing" ||
      agent.status === "running" ||
      agent.activeTurn ||
      agent.pendingPermissions?.length ||
      (agent.backgroundWork?.runningCount ?? agent.backgroundWork?.count),
  );
}

function formatError(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim();
  }
  return String(error);
}

function expectedToolForSlot(slot: FactoryV2Slot): FactoryV2ToolName {
  if (slot === "planner") return FACTORY_V2_TOOL_NAMES.submitPlan;
  if (slot === "builder") return FACTORY_V2_TOOL_NAMES.submitBuild;
  return FACTORY_V2_TOOL_NAMES.submitReview;
}

function progressDetailForSlot(slot: FactoryV2Slot, reworkRound: number): string {
  if (slot === "planner") return "正在了解项目";
  if (slot === "builder") {
    return reworkRound > 0 ? `正在实现返工改动（第 ${reworkRound} 轮）` : "正在实现改动";
  }
  return "正在做独立复核";
}

function latestUserFeedback(run: FactoryRunV2, kind: string): string | null {
  for (let index = run.events.length - 1; index >= 0; index -= 1) {
    const event = run.events[index];
    if (event.kind === kind && event.detail.trim().length > 0) {
      return event.detail.trim();
    }
  }
  return null;
}

function formatUserConstraintsSection(run: FactoryRunV2): string[] {
  const sections: string[] = [];
  if (run.confirmedConstraints.length > 0) {
    sections.push(
      `用户已确认约束（必须严格遵守）：\n${run.confirmedConstraints.map((item, index) => `${index + 1}. ${item}`).join("\n")}`,
    );
  }
  const note = run.planNote?.trim();
  if (note && !run.confirmedConstraints.includes(note)) {
    sections.push(`用户补充说明：\n${note}`);
  }
  const answerEntries = Object.entries(run.planAnswers).filter(([, value]) => value.trim().length > 0);
  if (answerEntries.length > 0) {
    sections.push(
      `用户显式确认的问题答复：\n${answerEntries.map(([key, value]) => `- ${key}: ${value}`).join("\n")}`,
    );
  }
  return sections;
}

function describeDockerEnvLines(label: string, env: FactoryV2DockerEnv): string {
  const details = [
    `- 环境名称：${env.name}`,
    `- 模式：${FACTORY_V2_DOCKER_MODE_LABELS[env.mode]}`,
    ...(env.mode === "ssh" && env.sshHost ? [`- SSH 主机：${env.sshHost}`] : []),
    ...(env.baseDir ? [`- 部署目录：${env.baseDir}`] : []),
    ...(env.composeFile ? [`- Compose 文件：${env.composeFile}`] : []),
    ...(env.networkName ? [`- 外部网络：${env.networkName}`] : []),
    ...(env.previewDomain ? [`- 访问域名：${env.previewDomain}`] : []),
    ...(env.notes ? [`- 环境说明：${env.notes}`] : []),
  ];
  return `${label}\n${details.join("\n")}`;
}

function formatDockerEnvSection(
  previewEnv: FactoryV2DockerEnv | null,
  stagingEnv: FactoryV2DockerEnv | null,
): string[] {
  const blocks: string[] = [];
  if (previewEnv) {
    blocks.push(
      describeDockerEnvLines(
        "Preview 实时预览环境（每次代码改动后用于实时部署预览与验证，无需重复询问环境信息）：",
        previewEnv,
      ),
    );
  }
  if (stagingEnv) {
    blocks.push(
      describeDockerEnvLines(
        "Staging 稳定测试环境（仅用于稳定版本对外提供测试，开发/返工阶段严禁覆盖此环境）：",
        stagingEnv,
      ),
    );
  }
  return blocks;
}

function buildSlotPrompt(
  run: FactoryRunV2,
  slot: FactoryV2Slot,
  detectedCommands: readonly string[],
  previewEnv: FactoryV2DockerEnv | null,
  stagingEnv: FactoryV2DockerEnv | null,
): string {
  const isOpsLocal = run.executionKind === "ops-local";
  const header = [
    `任务标题：${run.title}`,
    `项目：${run.projectName}`,
    `执行模式：${isOpsLocal ? "运维/调研（不建分支）" : "代码改动"}`,
    ...(run.branch ? [`隔离分支：${run.branch}`] : []),
    `用户需求：\n${run.requirement}`,
    ...formatDockerEnvSection(previewEnv, stagingEnv),
    ...formatUserConstraintsSection(run),
  ];

  if (slot === "planner") {
    const revisionFeedback = latestUserFeedback(run, "plan_revised");
    const lines = [
      ...header,
      detectedCommands.length > 0
        ? `自动探测到的候选校验命令：${detectedCommands.join(" , ")}`
        : "未自动探测到校验命令，请根据目录结构补充合理校验命令（如无可留空）。",
    ];
    if (run.plan) {
      lines.push(`上一版方案摘要：${run.plan.summary}`);
    }
    if (revisionFeedback && !run.confirmedConstraints.includes(revisionFeedback)) {
      lines.push(`用户修改意见：\n${revisionFeedback}`);
    }
    lines.push(
      `请先只读调研并自行核实仓库/环境事实，不要修改代码，完成后必须调用工具 ${FACTORY_V2_TOOL_NAMES.submitPlan} 提交清晰决策卡：`,
      `- executionKind：修改 Git 源码填 "git-code"（批准后按需创建隔离工作树）；本地运维/环境/调研任务不改源码填 "ops-local"。\n- summary：1 句完整决策结论（≤80 字）；impact（≤30 字）与 riskLevel（"low" | "medium" | "high"）。\n- steps：1-4 条具体步骤（每条 ≤60 字）；acceptance：1-4 条可验证验收标准（每条 ≤60 字）。\n- questions：优先 0 题（能自己查的不要问用户）；仅在存在不可逆分叉或真正未知的用户约束时最多提 2 题（prompt ≤60 字，option ≤28 字，可选 tradeoff ≤50 字）；切勿编造用户事实，仅在有把握给出建议时填 recommended（须精确匹配某一项）。`,
      `面向用户的聊天回复请严格使用 GenUI 规范：开头 1 句纯文本结论，紧跟单个 \`\`\`ui 代码块，用 1 个 Card 组合 Callout（已核实前提）+ KeyValue（3-5 项关键事实）+ List（若有待确认项，配图标与短说明；无待确认项可省略），禁止输出大段散文或 Markdown 表格。`,
    );
    return lines.join("\n\n");
  }

  if (slot === "builder") {
    const lines = [...header];
    if (run.plan) {
      lines.push(
        `已批准方案摘要：${run.plan.summary}`,
        `实现步骤：\n${run.plan.steps.map((step, index) => `${index + 1}. ${step}`).join("\n")}`,
        `验收标准：\n${run.plan.acceptance.map((item) => `- ${item}`).join("\n")}`,
      );
      if (run.plan.commands.length > 0) {
        lines.push(`推荐验证命令：${run.plan.commands.join(" , ")}`);
      }
    }
    if (run.reworkRound > 0 && run.review && run.review.blockers.length > 0) {
      lines.push(
        `独立复核返工要求（第 ${run.reworkRound}/${run.maxRework} 轮，请逐项修复以下 P0/P1 阻断项）：\n${run.review.blockers.map((item, index) => `${index + 1}. ${item}`).join("\n")}`,
      );
    } else {
      const userChanges = latestUserFeedback(run, "changes_requested");
      if (userChanges && !run.confirmedConstraints.includes(userChanges)) {
        lines.push(`用户验收阶段新增修改要求：\n${userChanges}`);
      }
    }
    lines.push(
      isOpsLocal
        ? `请在当前任务目录中完成运维/调研执行（不要创建 Git 分支或无关提交），如适用可调用 ${FACTORY_V2_TOOL_NAMES.runChecks} 执行校验；完成后必须调用 ${FACTORY_V2_TOOL_NAMES.submitBuild} 提交结果报告（summary 限 1 句精炼结论与验证证明，≤60 字）。`
        : `请在隔离工作树中完成实现，并调用 ${FACTORY_V2_TOOL_NAMES.runChecks} 由宿主直接执行构建与测试验证；完成后必须调用 ${FACTORY_V2_TOOL_NAMES.submitBuild} 提交开发报告（summary 限 1 句精炼结果与实跑证明，≤60 字）。`,
      `面向用户的聊天回复请保持极简：1 句结论 + 单个 \`\`\`ui Card（用 KeyValue 汇总关键产出与检查结果，代码改动可附 Changes()），不写冗长过程说明。`,
    );
    return lines.join("\n\n");
  }

  const lines = [...header];
  if (run.plan) {
    lines.push(
      `已批准方案摘要：${run.plan.summary}`,
      `验收标准：\n${run.plan.acceptance.map((item) => `- ${item}`).join("\n")}`,
    );
  }
  if (run.build) {
    lines.push(
      `执行提交摘要：${run.build.summary}`,
      run.build.changedFiles.length > 0
        ? `变更/产出文件：${run.build.changedFiles.join(", ")}`
        : isOpsLocal
          ? "本次为本地运维/调研任务，无 Git 源码变更列表。"
          : "变更文件列表为空，请通过 git diff 核实。",
    );
  }
  const recentChecks = run.checkRuns.slice(-5);
  if (recentChecks.length > 0) {
    lines.push(
      `最近宿主实跑检查记录：\n${recentChecks.map((check) => `- ${check.command} (exit ${check.exitCode}): ${check.summary}`).join("\n")}`,
    );
  }
  lines.push(
    `当前返工轮次：${run.reworkRound}/${run.maxRework}。请以独立复核视角核验结果证明与已确认约束，可调用 ${FACTORY_V2_TOOL_NAMES.runChecks} 复验测试；切勿直接改动业务代码。`,
    `完成后必须调用 ${FACTORY_V2_TOOL_NAMES.submitReview}：summary 限 1 句清晰证明与结论（≤60 字）；仅将真实 P0/P1 缺陷放入 blockers（verdict="rework" 时 blockers 必须非空，verdict="approved" 时 blockers 必须为空）；对细枝末节的 P2 保持默认静默（非高价值建议直接留空，确有价值时 advisories 最多 3 条短句）。`,
    `面向用户的聊天回复请严格使用 GenUI 规范：开头 1 句复核结论，紧跟单个 \`\`\`ui Card，组合 Callout（通过/阻断结论）+ KeyValue（检查结果、变更范围、预览状态）+ Findings（仅在存在 P0/P1 阻断项时展示）${isOpsLocal ? "" : " + Changes()"}，禁止大段散文。`,
  );
  return lines.join("\n\n");
}

function buildReminderPrompt(slot: FactoryV2Slot, expectedTool: FactoryV2ToolName): string {
  return `你作为「${FACTORY_V2_SLOT_LABELS[slot]}」结束了本轮输出，但尚未调用结构化工具 ${expectedTool}。请立即调用 ${expectedTool} 提交本阶段结构化结果，不要只回复纯文本。`;
}

export class FactoryV2Runner {
  private readonly store: FactoryV2Store;
  private readonly hostChecks: HostChecksManager;
  private readonly prepareInvestigationImpl: typeof prepareInvestigationWorkspace;
  private readonly prepareWorktreeImpl: typeof prepareProjectWorktree;
  private readonly deliverImpl: typeof deliverRun;
  private readonly discardImpl: typeof discardDelivery;
  private readonly openOrUpdatePrImpl: typeof openOrUpdatePr;
  private readonly checkPrCiStatusImpl: typeof checkPrCiStatus;
  private readonly mergePrAndCleanupImpl: typeof mergePrAndCleanup;
  private readonly ciPollIntervalMs: number;
  private readonly ciPollMaxAttempts: number;
  private readonly detectCommandsImpl: typeof detectVerificationCommands;
  private readonly readSettingsImpl: () => Promise<FactoryV2Settings>;
  private readonly notifications?: PluginNotifications;
  private readonly now: () => string;
  private readonly exec?: DeliveryCommandRunner;
  private readonly turnTimeoutMs: number;

  private readonly runs = new Map<string, FactoryRunV2>();
  private readonly runQueues = new Map<string, Promise<unknown>>();
  private readonly worktreeMeta = new Map<string, WorktreeMeta>();
  private readonly agentBindings = new Map<string, { runId: string; slot: FactoryV2Slot }>();
  private readonly pendingSubmissions = new Map<string, SubmissionTracker>();
  private readonly turnTokens = new Map<string, number>();
  private readonly turnAborts = new Map<string, AbortController>();
  private readonly activeLoops = new Map<string, Promise<void>>();
  private readonly subscribers = new Set<Subscriber>();

  private loaded = false;
  private loadingPromise: Promise<void> | null = null;
  private lastPaseo: PaseoApi | null = null;
  private cachedSettings: FactoryV2Settings | null = null;
  private closed = false;

  constructor(options: FactoryV2RunnerOptions) {
    this.readSettingsImpl = options.settings;
    this.notifications = options.notifications;
    this.store = options.store ?? new FactoryV2Store();
    this.hostChecks = options.hostChecks ?? new HostChecksManager({ now: options.now });
    this.prepareInvestigationImpl = options.prepareInvestigation ?? prepareInvestigationWorkspace;
    this.prepareWorktreeImpl = options.prepareWorktree ?? prepareProjectWorktree;
    this.deliverImpl = options.deliver ?? deliverRun;
    this.discardImpl = options.discard ?? discardDelivery;
    this.openOrUpdatePrImpl = options.openOrUpdatePr ?? openOrUpdatePr;
    this.checkPrCiStatusImpl = options.checkPrCiStatus ?? checkPrCiStatus;
    this.mergePrAndCleanupImpl = options.mergePrAndCleanup ?? mergePrAndCleanup;
    this.ciPollIntervalMs = options.ciPollIntervalMs ?? DEFAULT_CI_POLL_INTERVAL_MS;
    this.ciPollMaxAttempts = options.ciPollMaxAttempts ?? DEFAULT_CI_POLL_MAX_ATTEMPTS;
    this.detectCommandsImpl = options.detectCommands ?? detectVerificationCommands;
    this.now = options.now ?? (() => new Date().toISOString());
    this.exec = options.exec;
    this.turnTimeoutMs = options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
  }

  getToolHandlers(): FactoryV2ToolHandlers {
    return {
      onSubmitPlan: (agentId, input) => this.handleToolSubmitPlan(agentId, input),
      onRunChecks: (agentId, input) => this.handleToolRunChecks(agentId, input),
      onSubmitBuild: (agentId, input) => this.handleToolSubmitBuild(agentId, input),
      onSubmitReview: (agentId, input) => this.handleToolSubmitReview(agentId, input),
      autopilot: {
        onLaunchAutopilot: (params, paseo) =>
          this.startRun(
            {
              workspaceId: params.workspaceId,
              sourceAgentId: params.sourceAgentId,
              title: params.title,
              requirement: params.requirement,
              approvedPlan: params.approvedPlan,
              baseBranch: params.baseBranch,
              previewEnvId: params.previewEnvId,
              stagingEnvId: params.stagingEnvId,
              autopilot: true,
              autoMergePr: params.autoMergePr,
              executionKindHint: params.executionKind,
              skipPlanConfirm: true,
            },
            paseo,
          ),
        onGetStatus: async (runId) => {
          await this.ensureLoaded();
          if (runId) {
            const found = this.runs.get(runId);
            return found ? [structuredClone(found)] : [];
          }
          return [...this.runs.values()]
            .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
            .map((run) => structuredClone(run));
        },
        onDeployStaging: (runId, stagingEnvId) => this.deployStaging({ runId, stagingEnvId }),
        onListDockerEnvs: async () => {
          const settings = await this.readSettings();
          return settings.dockerEnvironments;
        },
      },
    };
  }

  updateSettings(next: FactoryV2Settings): void {
    this.cachedSettings = next;
    void this.broadcast();
  }

  async getRun(runId: string): Promise<FactoryRunV2 | null> {
    await this.ensureLoaded();
    const run = this.runs.get(runId);
    return run ? structuredClone(run) : null;
  }

  async waitForIdle(runId?: string): Promise<void> {
    if (runId) {
      const loop = this.activeLoops.get(runId);
      if (loop) await loop;
      const queued = this.runQueues.get(runId);
      if (queued) await queued.catch(() => {});
      return;
    }
    while (this.activeLoops.size > 0) {
      await Promise.all([...this.activeLoops.values()]);
    }
    await Promise.all([...this.runQueues.values()].map((task) => task.catch(() => {})));
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (!this.loadingPromise) {
      this.loadingPromise = this.loadFromDisk();
    }
    await this.loadingPromise;
  }

  private async loadFromDisk(): Promise<void> {
    const loadedRuns = await this.store.load();
    let recovered = false;
    const timestamp = this.now();
    for (const loadedRun of loadedRuns) {
      const next =
        loadedRun.status === "running"
          ? markInterrupted(loadedRun, "服务重启导致任务中断，点击「一键续跑」可从当前阶段继续", timestamp)
          : loadedRun;
      if (next !== loadedRun) {
        recovered = true;
      }
      this.runs.set(next.id, next);
      if (next.slotAgentIds) {
        for (const [slot, agentId] of Object.entries(next.slotAgentIds)) {
          if (agentId && (slot === "planner" || slot === "builder" || slot === "reviewer")) {
            this.agentBindings.set(agentId, { runId: next.id, slot });
          }
        }
      }
    }
    if (recovered && !this.store.storageWarning) {
      await this.store.save(this.runs.values());
    }
    this.loaded = true;
  }

  private async readSettings(): Promise<FactoryV2Settings> {
    if (this.cachedSettings) return this.cachedSettings;
    try {
      const loaded = await this.readSettingsImpl();
      this.cachedSettings = loaded;
      return loaded;
    } catch {
      return DEFAULT_FACTORY_V2_SETTINGS;
    }
  }

  private enqueue<T>(runId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.runQueues.get(runId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(operation);
    const tracked = current.catch(() => {}).finally(() => {
      if (this.runQueues.get(runId) === tracked) {
        this.runQueues.delete(runId);
      }
    });
    this.runQueues.set(runId, tracked);
    return current;
  }

  private currentTurnToken(runId: string): number {
    return this.turnTokens.get(runId) ?? 0;
  }

  private bumpTurnToken(runId: string): number {
    const next = this.currentTurnToken(runId) + 1;
    this.turnTokens.set(runId, next);
    const controller = this.turnAborts.get(runId);
    if (controller) {
      this.turnAborts.delete(runId);
      controller.abort();
    }
    return next;
  }

  private async raceWaitForFinish(
    agent: AgentHandle,
    signal: AbortSignal,
  ): Promise<Awaited<ReturnType<AgentHandle["waitForFinish"]>> | null> {
    if (signal.aborted) return null;
    let onAbort: (() => void) | null = null;
    const aborted = new Promise<null>((resolve) => {
      onAbort = () => resolve(null);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const waitPromise = agent.waitForFinish(this.turnTimeoutMs);
    waitPromise.catch(() => {});
    try {
      return await Promise.race([waitPromise, aborted]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  private async waitForPermissionCleared(
    agent: AgentHandle,
    permissionId: string,
    signal: AbortSignal,
    isCurrent: () => boolean,
  ): Promise<void> {
    let wake: (() => void) | null = null;
    const trigger = () => {
      const resolve = wake;
      wake = null;
      resolve?.();
    };
    const onAbort = () => trigger();
    signal.addEventListener("abort", onAbort, { once: true });
    const unsubscribe =
      typeof agent.subscribe === "function"
        ? agent.subscribe((update) => {
            if (
              update.kind !== "upsert" ||
              !update.agent.pendingPermissions?.some((item) => item.id === permissionId)
            ) {
              trigger();
            }
          })
        : () => {};
    try {
      while (isCurrent() && !signal.aborted) {
        const snap = await agent.refresh().catch(() => null);
        if (!isCurrent() || signal.aborted) return;
        if (!snap || snap.agent.archivedAt || snap.agent.status === "closed") return;
        if (!snap.agent.pendingPermissions?.some((item) => item.id === permissionId)) return;
        await new Promise<void>((resolve) => {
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
      signal.removeEventListener("abort", onAbort);
      unsubscribe();
    }
  }

  private async awaitAgentTurn(
    run: FactoryRunV2,
    slot: FactoryV2Slot,
    agent: AgentHandle,
    signal: AbortSignal,
    isCurrent: () => boolean,
  ): Promise<TurnOutcome | null> {
    let waitResult = await this.raceWaitForFinish(agent, signal);
    while (waitResult && (waitResult.status === "permission" || waitResult.status === "timeout") && isCurrent()) {
      const snap = await agent.refresh().catch(() => null);
      if (!isCurrent() || signal.aborted) return null;
      if (waitResult.status === "timeout") {
        const refreshed = snap?.agent;
        if (!refreshed || refreshed.archivedAt || refreshed.status === "closed") {
          return { status: "error", error: "岗位会话已关闭或归档，本轮未产出回复" };
        }
        if (refreshed.lastError) {
          return { status: "error", error: refreshed.lastError };
        }
        if (refreshed.pendingPermissions?.length) {
          waitResult = { ...waitResult, status: "permission", error: null };
          continue;
        }
        if (isAgentBusy(refreshed)) {
          waitResult = await this.raceWaitForFinish(agent, signal);
          continue;
        }
        if (refreshed.status === "idle") {
          return { status: "idle", error: null };
        }
        return { status: "error", error: `岗位会话状态异常（${refreshed.status}）` };
      }

      const pending = snap?.agent.pendingPermissions?.[0];
      if (!pending) {
        waitResult = await this.raceWaitForFinish(agent, signal);
        continue;
      }
      await this.enqueue(run.id, async () => {
        if (!isCurrent() || signal.aborted) return;
        const latest = this.runs.get(run.id);
        if (!latest || latest.status !== "running") return;
        await this.commitRun(
          recordProgress(
            latest,
            slot,
            "permission_waiting",
            `正在等待权限确认：${pending.title ?? pending.name}`,
            this.now(),
          ),
        );
      });
      if (!isCurrent() || signal.aborted) return null;
      void this.notify({
        title: "软件工厂｜等待会话权限",
        body: `「${run.title}」的${FACTORY_V2_SLOT_LABELS[slot]}岗位正在等待权限确认：${pending.title ?? pending.name}`,
        key: `factory-v2-perm:${run.id}:${pending.id}`,
        open: { type: "agent", agentId: agent.id },
      });
      await this.waitForPermissionCleared(agent, pending.id, signal, isCurrent);
      if (!isCurrent() || signal.aborted) return null;
      waitResult = await this.raceWaitForFinish(agent, signal);
    }
    if (!waitResult || !isCurrent()) return null;
    if (waitResult.status === "idle" && !waitResult.error) {
      return { status: "idle", error: null };
    }
    return {
      status: "error",
      error: waitResult.error || `岗位会话异常结束（${waitResult.status}）`,
    };
  }

  private requireRun(runId: string): FactoryRunV2 {
    const run = this.runs.get(runId);
    if (!run) {
      throw new Error(`未找到工厂任务：${runId}`);
    }
    return run;
  }

  private async commitRun(next: FactoryRunV2): Promise<FactoryRunV2> {
    this.runs.set(next.id, next);
    await this.store.save(this.runs.values());
    void this.broadcast();
    return structuredClone(next);
  }

  private async notify(input: PluginNotificationSendInput): Promise<void> {
    if (!this.notifications) return;
    await this.notifications.send(input).catch(() => {});
  }

  private async buildSnapshot(filter: FactoryV2SnapshotInput, paseo?: PaseoApi | null): Promise<FactoryV2Snapshot> {
    await this.ensureLoaded();
    const activePaseo = paseo ?? this.lastPaseo;
    const settings = await this.readSettings();
    let profiles: FactoryV2ProfileInfo[] = [];
    if (activePaseo) {
      try {
        const rawProfiles = await readV2Profiles(activePaseo);
        profiles = rawProfiles.map(toV2ProfileInfo);
      } catch {
        profiles = [];
      }
    }
    const slotBindings = resolveSlotBindings(profiles, settings.slotProfileIds);
    const legacyRuns = await this.store.loadLegacySummaries();
    const filteredRuns = retainRunsV2(this.runs.values()).filter((run) => {
      if (filter.workspaceId && run.workspaceId !== filter.workspaceId) return false;
      if (filter.projectId && run.projectId !== filter.projectId) return false;
      return true;
    });
    return FactoryV2SnapshotSchema.parse({
      runs: filteredRuns,
      legacyRuns,
      profiles,
      slotBindings,
      settings,
      updatedAt: this.now(),
    });
  }

  private async broadcast(): Promise<void> {
    if (this.closed || this.subscribers.size === 0) return;
    const targets = [...this.subscribers];
    await Promise.all(
      targets.map(async (subscriber) => {
        try {
          const snap = await this.buildSnapshot(subscriber.filter, this.lastPaseo);
          await subscriber.push(snap);
        } catch {
          this.subscribers.delete(subscriber);
          subscriber.stop();
        }
      }),
    );
  }

  async snapshot(filter: FactoryV2SnapshotInput = {}, paseo?: PaseoApi): Promise<FactoryV2Snapshot> {
    if (paseo) this.lastPaseo = paseo;
    return this.buildSnapshot(filter, paseo);
  }

  async subscribe(
    filter: FactoryV2WatchInput,
    push: (snapshot: FactoryV2Snapshot) => Promise<void>,
    signal: AbortSignal,
    paseo: PaseoApi,
    onDone?: (error?: unknown) => void,
  ): Promise<void> {
    this.lastPaseo = paseo;
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      this.subscribers.delete(subscriber);
      onDone?.(error);
    };
    const subscriber: Subscriber = {
      filter,
      push,
      stop: () => finish(),
    };
    if (signal.aborted) {
      finish();
      return;
    }
    this.subscribers.add(subscriber);
    signal.addEventListener("abort", () => finish(), { once: true });
    try {
      const initial = await this.buildSnapshot(filter, paseo);
      if (!signal.aborted) {
        await push(initial);
      }
    } catch (error) {
      finish(error);
    }
  }

  async startRun(input: FactoryV2StartRunInput, paseo: PaseoApi): Promise<FactoryRunV2> {
    await this.ensureLoaded();
    this.lastPaseo = paseo;
    const runId = randomUUID();
    const rawTitle =
      input.title?.trim() ||
      input.requirement
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0)
        ?.slice(0, 80) ||
      "factory-task";

    const prepared = await this.prepareInvestigationImpl({
      projectId: input.projectId,
      workspaceId: input.workspaceId,
      title: rawTitle,
      paseo,
    });

    this.worktreeMeta.set(runId, {
      projectCwd: prepared.projectCwd,
      isGitRepo: prepared.isGitRepo,
      baseBranch: input.baseBranch,
      ownershipToken: null,
      detectedCommands: prepared.verificationCommands,
    });

    const executionKind = !prepared.isGitRepo
      ? "ops-local"
      : (input.executionKindHint ?? "git-code");

    const settings = await this.readSettings();
    const previewEnv = resolveDockerEnvByRoleV2(settings, "preview", input.previewEnvId);
    const stagingEnv = resolveDockerEnvByRoleV2(settings, "staging", input.stagingEnvId);

    const created = createRunV2(
      {
        id: runId,
        projectId: prepared.projectId,
        projectName: prepared.projectName,
        workspaceId: prepared.workspaceId,
        workspaceName: prepared.workspaceName,
        cwd: prepared.cwd,
        branch: prepared.branch,
        baseSha: prepared.baseSha,
        executionKind,
        worktreeIsolated: false,
        autopilot: input.autopilot ?? false,
        autoMergePr: input.autoMergePr ?? settings.autoMergePr,
        approvedPlan: input.approvedPlan ?? null,
        previewEnvId: previewEnv?.id ?? null,
        previewEnvName: previewEnv?.name ?? null,
        stagingEnvId: stagingEnv?.id ?? null,
        stagingEnvName: stagingEnv?.name ?? null,
        leadAgentId: input.sourceAgentId ?? null,
        title: input.title,
        requirement: input.requirement,
        skipPlanConfirm: input.skipPlanConfirm ?? true,
      },
      this.now(),
    );

    const saved = await this.commitRun(created);
    this.scheduleDrive(created.id, paseo);
    return saved;
  }

  async approvePlan(input: FactoryV2ApprovePlanInput, paseo: PaseoApi): Promise<FactoryRunV2> {
    await this.ensureLoaded();
    this.lastPaseo = paseo;
    const updated = await this.enqueue(input.runId, async () => {
      const current = this.requireRun(input.runId);
      const next = applyApprovePlan(
        current,
        input.expectedRevision,
        { answers: input.answers, note: input.note },
        this.now(),
      );
      return this.commitRun(next);
    });
    this.scheduleDrive(input.runId, paseo);
    return updated;
  }

  async revisePlan(input: FactoryV2RevisePlanInput, paseo: PaseoApi): Promise<FactoryRunV2> {
    await this.ensureLoaded();
    this.lastPaseo = paseo;
    const updated = await this.enqueue(input.runId, async () => {
      const current = this.requireRun(input.runId);
      const next = applyRevisePlan(current, input.expectedRevision, input.feedback, this.now());
      return this.commitRun(next);
    });
    this.scheduleDrive(input.runId, paseo);
    return updated;
  }

  async acceptRun(input: FactoryV2AcceptRunInput, paseo: PaseoApi): Promise<FactoryRunV2> {
    await this.ensureLoaded();
    this.lastPaseo = paseo;
    return this.enqueue(input.runId, async () => {
      const current = this.requireRun(input.runId);
      if (current.revision !== input.expectedRevision) {
        throw new Error(
          `任务状态已变更（当前版本 v${current.revision}，请求版本 v${input.expectedRevision}），请刷新后重试`,
        );
      }
      if (current.phase !== "review" || !["ready", "interrupted", "failed"].includes(current.status)) {
        throw new Error(`当前状态（${current.phase}/${current.status}）无法采纳交付`);
      }

      const blockerCount = current.review?.blockers.length ?? 0;
      if (
        blockerCount > 0 &&
        (input.mode === "merge-local" || input.mode === "push-pr") &&
        !input.allowBlockedAccept
      ) {
        throw new Error(
          `存在 ${blockerCount} 项未解决阻断问题，无法直接合并或推送 PR。请先修复阻塞项，或显式确认忽略阻塞强制交付。`,
        );
      }

      const settings = await this.readSettings();
      const shouldCleanup =
        current.worktreeIsolated &&
        input.mode !== "complete-report" &&
        (input.cleanupWorktree ?? (input.mode === "keep-branch" ? false : settings.cleanupWorktreeOnFinish));
      if (shouldCleanup) {
        await this.hostChecks.releaseRunPreview(current.id).catch(() => {});
      }

      const meta = this.worktreeMeta.get(current.id);
      const delivery = await this.deliverImpl({
        run: current,
        mode: input.mode,
        projectCwd: meta?.projectCwd,
        targetBranch: input.targetBranch,
        prTitle: input.prTitle,
        prBody: input.prBody,
        note: input.note,
        cleanupWorktree: shouldCleanup,
        ownershipToken: meta?.ownershipToken,
        paseo,
        exec: this.exec,
        now: this.now,
      });

      await this.hostChecks.releaseRunPreview(current.id).catch(() => {});
      const next = completeDelivery(current, input.expectedRevision, delivery, this.now(), {
        allowBlockedAccept: input.allowBlockedAccept,
      });
      return this.commitRun(next);
    });
  }

  async requestChanges(input: FactoryV2RequestChangesInput, paseo: PaseoApi): Promise<FactoryRunV2> {
    await this.ensureLoaded();
    this.lastPaseo = paseo;
    const updated = await this.enqueue(input.runId, async () => {
      const current = this.requireRun(input.runId);
      const next = requestChangesFromReview(
        current,
        input.expectedRevision,
        input.feedback,
        input.selectedAdvisories,
        this.now(),
      );
      return this.commitRun(next);
    });
    this.scheduleDrive(input.runId, paseo);
    return updated;
  }

  async discardRun(input: FactoryV2DiscardRunInput, paseo: PaseoApi): Promise<FactoryRunV2> {
    await this.ensureLoaded();
    this.lastPaseo = paseo;
    return this.enqueue(input.runId, async () => {
      const current = this.requireRun(input.runId);
      const canceled = applyDiscardRun(current, input.expectedRevision, input.reason, this.now());
      this.bumpTurnToken(current.id);
      this.pendingSubmissions.delete(current.id);
      await this.interruptActiveAgent(current, paseo);
      await this.hostChecks.releaseRunPreview(current.id).catch(() => {});

      const settings = await this.readSettings();
      const shouldCleanup = current.worktreeIsolated && (input.cleanupWorktree ?? settings.cleanupWorktreeOnFinish);
      if (shouldCleanup) {
        const meta = this.worktreeMeta.get(current.id);
        const projectCwd =
          meta?.projectCwd ?? (await resolveProjectRepoRoot(current.cwd, this.exec).catch(() => null));
        if (projectCwd) {
          await this.discardImpl({
            workspaceId: current.workspaceId,
            cwd: current.cwd,
            projectCwd,
            branch: current.branch,
            ownershipToken: meta?.ownershipToken,
            paseo,
            exec: this.exec,
          }).catch(() => {});
        }
      }
      return this.commitRun(canceled);
    });
  }

  async controlRun(input: FactoryV2ControlRunInput, paseo: PaseoApi): Promise<FactoryRunV2> {
    await this.ensureLoaded();
    this.lastPaseo = paseo;
    const updated = await this.enqueue(input.runId, async () => {
      const current = this.requireRun(input.runId);
      if (input.action === "pause") {
        const paused = pauseRun(current, input.expectedRevision, input.note, this.now());
        this.bumpTurnToken(current.id);
        this.pendingSubmissions.delete(current.id);
        await this.interruptActiveAgent(current, paseo);
        return this.commitRun(paused);
      }
      if (input.action === "resume") {
        const resumed = resumeRun(current, input.expectedRevision, input.note, this.now());
        return this.commitRun(resumed);
      }
      const retried = retryRun(current, input.expectedRevision, input.note, this.now());
      this.bumpTurnToken(current.id);
      this.pendingSubmissions.delete(current.id);
      return this.commitRun(retried);
    });

    if (updated.status === "running" && updated.activeSlot) {
      this.scheduleDrive(updated.id, paseo);
    }
    return updated;
  }

  async runChecks(
    input: FactoryV2RunChecksInput,
    paseo?: PaseoApi,
  ): Promise<{ run: FactoryRunV2; checkRun: FactoryV2CheckRun | null }> {
    await this.ensureLoaded();
    if (paseo) this.lastPaseo = paseo;
    return this.enqueue(input.runId, async () => {
      let current = this.requireRun(input.runId);
      const command = await this.resolveCheckCommand(current, input.command);
      let checkRun: FactoryV2CheckRun | null = null;
      let preview: FactoryV2Preview | undefined;

      if (command) {
        current = await this.commitRun(
          recordProgress(current, "host", "check_started", `正在运行验证检查：${command}`, this.now()),
        );
        checkRun = await this.hostChecks.runHostCheck({
          runId: current.id,
          cwd: current.cwd,
          command,
        });
      } else if (!input.withPreview) {
        throw new Error("未配置或探测到可执行的验证命令，请显式指定 command");
      }

      if (input.withPreview) {
        const settings = await this.readSettings();
        preview = await this.hostChecks.syncHybridPreview({
          runId: current.id,
          cwd: current.cwd,
          settings,
          previewEnvId: current.previewEnvId,
        });
      }

      const next = checkRun
        ? recordCheckRun(current, checkRun, preview, this.now())
        : recordPreview(current, preview!, this.now());
      const saved = await this.commitRun(next);
      return { run: saved, checkRun };
    });
  }

  async deleteRuns(input: FactoryV2DeleteRunsInput): Promise<{ deletedIds: string[]; skippedIds: string[] }> {
    await this.ensureLoaded();
    const deletedIds: string[] = [];
    const skippedIds: string[] = [];
    for (const runId of input.runIds) {
      const existing = this.runs.get(runId);
      if (!existing || existing.status === "running") {
        skippedIds.push(runId);
        continue;
      }
      this.runs.delete(runId);
      this.worktreeMeta.delete(runId);
      this.pendingSubmissions.delete(runId);
      for (const [agentId, binding] of [...this.agentBindings.entries()]) {
        if (binding.runId === runId) {
          this.agentBindings.delete(agentId);
        }
      }
      await this.hostChecks.releaseRunPreview(runId).catch(() => {});
      deletedIds.push(runId);
    }
    if (deletedIds.length > 0) {
      await this.store.save(this.runs.values());
      void this.broadcast();
    }
    return { deletedIds, skippedIds };
  }

  async archiveRuns(
    input: FactoryV2ArchiveRunsInput,
  ): Promise<{ runs: FactoryRunV2[]; archivedIds: string[]; skippedIds: string[] }> {
    await this.ensureLoaded();
    const targetArchived = input.archived ?? true;
    const nowIso = this.now();
    const seen = new Set<string>();
    const updatedRuns: FactoryRunV2[] = [];
    const archivedIds: string[] = [];
    const skippedIds: string[] = [];

    for (const runId of input.runIds) {
      if (seen.has(runId)) continue;
      seen.add(runId);
      const existing = this.runs.get(runId);
      if (!existing) {
        skippedIds.push(runId);
        continue;
      }
      if (targetArchived) {
        if (!isFactoryV2TerminalPhase(existing.phase) || existing.archivedAt !== null) {
          skippedIds.push(runId);
          continue;
        }
      } else if (existing.archivedAt === null) {
        skippedIds.push(runId);
        continue;
      }

      const next = FactoryRunV2Schema.parse({
        ...existing,
        revision: existing.revision + 1,
        archivedAt: targetArchived ? nowIso : null,
        updatedAt: nowIso,
      });
      this.runs.set(runId, next);
      updatedRuns.push(next);
      archivedIds.push(runId);
    }

    if (archivedIds.length > 0) {
      await this.store.save(this.runs.values());
      void this.broadcast();
    }
    return { runs: updatedRuns, archivedIds, skippedIds };
  }

  async probeDocker(env: FactoryV2DockerEnv): Promise<FactoryV2DockerProbeResult> {
    return this.hostChecks.probeDockerEnvironment(env);
  }

  async deployStaging(
    input: FactoryV2DeployStagingInput,
  ): Promise<{ run: FactoryRunV2; deployment: FactoryV2Preview }> {
    await this.ensureLoaded();
    return this.enqueue(input.runId, async () => {
      const current = this.requireRun(input.runId);
      if (current.phase !== "review" && current.phase !== "done") {
        throw new Error("仅验收就绪或已完成的稳定版本才能发布到 Staging 环境");
      }
      const settings = await this.readSettings();
      const stagingEnv = resolveDockerEnvByRoleV2(
        settings,
        "staging",
        input.stagingEnvId ?? current.stagingEnvId,
      );
      if (!stagingEnv) {
        throw new Error("尚未配置 Staging 稳定测试环境，请先在软件工厂设置中添加");
      }
      const deployment = await this.hostChecks.deployStagingEnvironment({
        runId: current.id,
        cwd: current.cwd,
        stagingEnv,
      });
      const next = recordStagingDeployment(
        current,
        deployment,
        stagingEnv.id,
        stagingEnv.name,
        this.now(),
      );
      const saved = await this.commitRun(next);
      return { run: saved, deployment };
    });
  }

  async getDiff(input: FactoryV2GetDiffInput): Promise<FactoryV2Diff> {
    await this.ensureLoaded();
    const current = this.requireRun(input.runId);
    const meta = this.worktreeMeta.get(current.id);
    if (current.executionKind === "ops-local" || (meta && !meta.isGitRepo)) {
      return {
        branch: current.branch ?? "",
        baseSha: current.baseSha ?? null,
        stat: "",
        files: [],
        patch: "",
        truncated: false,
      };
    }
    return this.hostChecks.collectWorktreeDiff({
      cwd: current.cwd,
      baseSha: current.baseSha,
    });
  }

  async getSessionDetail(
    input: FactoryV2GetSessionDetailInput,
    paseo: PaseoApi,
  ): Promise<FactoryV2SessionDetail> {
    await this.ensureLoaded();
    const current = this.requireRun(input.runId);
    return fetchRunSessionDetail(current, input.agentId, paseo, input.limit ?? 80);
  }

  async releaseWorkspacePreviews(workspaceId: string): Promise<void> {
    await this.ensureLoaded();
    for (const run of this.runs.values()) {
      if (run.workspaceId === workspaceId) {
        await this.hostChecks.releaseRunPreview(run.id).catch(() => {});
      }
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const controller of this.turnAborts.values()) {
      controller.abort();
    }
    this.turnAborts.clear();
    for (const subscriber of [...this.subscribers]) {
      subscriber.stop();
    }
    this.subscribers.clear();
    await this.hostChecks.close();
  }

  private resolveAgentBinding(agentId: string): { runId: string; slot: FactoryV2Slot } {
    const direct = this.agentBindings.get(agentId);
    if (direct) return direct;
    for (const run of this.runs.values()) {
      if (run.activeAgentId === agentId && run.activeSlot) {
        return { runId: run.id, slot: run.activeSlot };
      }
      if (run.slotAgentIds) {
        for (const [slot, mappedId] of Object.entries(run.slotAgentIds)) {
          if (mappedId === agentId && (slot === "planner" || slot === "builder" || slot === "reviewer")) {
            return { runId: run.id, slot };
          }
        }
      }
    }
    throw new Error(`未找到与会话 ${agentId} 绑定的工厂任务`);
  }

  private markSubmissionReceived(runId: string, slot: FactoryV2Slot): void {
    const tracker = this.pendingSubmissions.get(runId);
    if (tracker && tracker.slot === slot) {
      tracker.received = true;
    }
  }

  private async handleToolSubmitPlan(agentId: string, input: FactoryV2SubmitPlanInput): Promise<FactoryV2ToolAck> {
    await this.ensureLoaded();
    const binding = this.resolveAgentBinding(agentId);
    if (binding.slot !== "planner") {
      throw new Error(`仅规划岗位可调用 ${FACTORY_V2_TOOL_NAMES.submitPlan}`);
    }
    const saved = await this.enqueue(binding.runId, async () => {
      const current = this.requireRun(binding.runId);
      const isGitRepo = this.worktreeMeta.get(binding.runId)?.isGitRepo;
      const next = recordPlan(current, input, this.now(), isGitRepo !== undefined ? { isGitRepo } : undefined);
      this.markSubmissionReceived(binding.runId, "planner");
      return this.commitRun(next);
    });
    if (saved.status === "needs_input") {
      void this.notify({
        title: "软件工厂｜方案待确认",
        body: `「${saved.title}」已生成实现方案，等待你确认后开始开发。`,
        key: `factory-v2-plan:${saved.id}:${saved.revision}`,
        open: { type: "workspace", workspaceId: saved.workspaceId },
      });
    } else if (saved.status === "running" && this.lastPaseo && !this.activeLoops.has(saved.id)) {
      this.scheduleDrive(saved.id, this.lastPaseo);
    }
    return { ok: true, phase: saved.phase, status: saved.status };
  }

  private async handleToolRunChecks(agentId: string, input: ToolRunChecksInput): Promise<FactoryV2RunChecksResult> {
    await this.ensureLoaded();
    const binding = this.resolveAgentBinding(agentId);
    if (binding.slot !== "builder" && binding.slot !== "reviewer") {
      throw new Error(`当前岗位（${binding.slot}）不支持执行检查命令`);
    }
    const { checkRun, run } = await this.runChecks({
      runId: binding.runId,
      command: input.command,
      withPreview: input.withPreview,
    });
    const preview = run.preview;
    return {
      exitCode: checkRun ? checkRun.exitCode : 0,
      command: checkRun?.command,
      passed: checkRun?.passed,
      failed: checkRun?.failed,
      skipped: checkRun?.skipped,
      durationMs: checkRun?.durationMs,
      summary: checkRun ? checkRun.summary : preview?.note ?? "已刷新预览状态",
      logUrl: checkRun?.logUrl ?? null,
      source: checkRun?.source ?? preview?.source,
      previewUrl: preview?.url ?? null,
      previewStatus: preview?.status ?? null,
      previewNote: preview?.note ?? null,
    };
  }

  private async collectDiffStatsSafe(run: FactoryRunV2): Promise<FactoryV2DiffStats | null> {
    const meta = this.worktreeMeta.get(run.id);
    if (run.executionKind === "ops-local" || (meta && !meta.isGitRepo)) {
      return null;
    }
    try {
      const diff = await this.hostChecks.collectWorktreeDiff({
        cwd: run.cwd,
        baseSha: run.baseSha,
      });
      let insertions = 0;
      let deletions = 0;
      for (const file of diff.files) {
        insertions += file.insertions;
        deletions += file.deletions;
      }
      return {
        fileCount: diff.files.length,
        insertions,
        deletions,
        files: diff.files.slice(0, 60),
      };
    } catch {
      return null;
    }
  }

  private async handleToolSubmitBuild(agentId: string, input: FactoryV2SubmitBuildInput): Promise<FactoryV2ToolAck> {
    await this.ensureLoaded();
    const binding = this.resolveAgentBinding(agentId);
    if (binding.slot !== "builder") {
      throw new Error(`仅编码岗位可调用 ${FACTORY_V2_TOOL_NAMES.submitBuild}`);
    }
    const saved = await this.enqueue(binding.runId, async () => {
      const current = this.requireRun(binding.runId);
      const diffStats = await this.collectDiffStatsSafe(current);
      let next = recordBuild(
        current,
        {
          summary: input.summary,
          changedFiles: input.changedFiles,
          commitSha: input.commitSha,
          at: this.now(),
        },
        this.now(),
      );
      if (diffStats) {
        next = recordDiffStats(next, diffStats, this.now());
      }
      this.markSubmissionReceived(binding.runId, "builder");
      return this.commitRun(next);
    });
    if (saved.status === "running" && this.lastPaseo && !this.activeLoops.has(saved.id)) {
      this.scheduleDrive(saved.id, this.lastPaseo);
    }
    return { ok: true, phase: saved.phase, status: saved.status, activeSlot: saved.activeSlot };
  }

  private async handleToolSubmitReview(agentId: string, input: FactoryV2SubmitReviewInput): Promise<FactoryV2ToolAck> {
    await this.ensureLoaded();
    const binding = this.resolveAgentBinding(agentId);
    if (binding.slot !== "reviewer") {
      throw new Error(`仅独立复核岗位可调用 ${FACTORY_V2_TOOL_NAMES.submitReview}`);
    }
    const saved = await this.enqueue(binding.runId, async () => {
      const current = this.requireRun(binding.runId);
      const diffStats = await this.collectDiffStatsSafe(current);
      let next = recordReview(
        current,
        {
          verdict: input.verdict,
          summary: input.summary,
          blockers: input.blockers,
          advisories: input.advisories,
          unverified: input.unverified,
          commitSha: input.commitSha,
          at: this.now(),
        },
        this.now(),
      );
      if (diffStats) {
        next = recordDiffStats(next, diffStats, this.now());
      }
      this.markSubmissionReceived(binding.runId, "reviewer");
      return this.commitRun(next);
    });
    if (saved.phase === "review" && saved.status === "ready") {
      void this.notify({
        title: "软件工厂｜等待验收交付",
        body: `「${saved.title}」已完成开发与独立复核，请验收交付。`,
        key: `factory-v2-review:${saved.id}:${saved.revision}`,
        open: { type: "workspace", workspaceId: saved.workspaceId },
      });
    } else if (saved.status === "running" && this.lastPaseo && !this.activeLoops.has(saved.id)) {
      this.scheduleDrive(saved.id, this.lastPaseo);
    }
    return {
      ok: true,
      phase: saved.phase,
      status: saved.status,
      reworkRound: saved.reworkRound,
    };
  }

  private async resolveCheckCommand(run: FactoryRunV2, explicitCommand?: string): Promise<string | null> {
    const trimmed = explicitCommand?.trim();
    if (trimmed) return trimmed;
    const planCommand = run.plan?.commands.find((cmd) => cmd.trim().length > 0);
    if (planCommand) return planCommand.trim();
    const cached = this.worktreeMeta.get(run.id)?.detectedCommands;
    if (cached && cached.length > 0) return cached[0];
    const detected = await this.detectCommandsImpl(run.cwd).catch(() => []);
    if (detected.length > 0) {
      const meta = this.worktreeMeta.get(run.id);
      if (meta) meta.detectedCommands = detected;
      return detected[0];
    }
    return null;
  }

  private async interruptActiveAgent(run: FactoryRunV2, paseo: PaseoApi): Promise<void> {
    if (!run.activeAgentId) return;
    const agent = paseo.agents.ref(run.activeAgentId);
    if (typeof agent.reload === "function") {
      await agent.reload().catch(() => null);
    }
  }

  private scheduleDrive(runId: string, paseo: PaseoApi): void {
    if (this.closed || this.activeLoops.has(runId)) return;
    const loop = this.driveRun(runId, paseo).finally(() => {
      if (this.activeLoops.get(runId) === loop) {
        this.activeLoops.delete(runId);
      }
      if (!this.closed) {
        const latest = this.runs.get(runId);
        const activePaseo = this.lastPaseo ?? paseo;
        if (latest && latest.status === "running" && latest.activeSlot !== null && activePaseo) {
          this.scheduleDrive(runId, activePaseo);
        }
      }
    });
    this.activeLoops.set(runId, loop);
  }

  private async resolveOrCreateSlotAgent(
    run: FactoryRunV2,
    slot: FactoryV2Slot,
    prompt: string,
    paseo: PaseoApi,
  ): Promise<AgentHandle> {
    const settings = await this.readSettings();
    const rawProfiles = await readV2Profiles(paseo);
    const profileInfos = rawProfiles.map(toV2ProfileInfo);
    const slotBindings = resolveSlotBindings(profileInfos, settings.slotProfileIds);
    const profile = resolveSlotProfile(rawProfiles, slotBindings, slot);
    if (!profile) {
      throw new Error(`未找到「${FACTORY_V2_SLOT_LABELS[slot]}」对应的可用模型预设，请在软件工厂设置中配置`);
    }

    const existingId = run.slotAgentIds?.[slot];
    if (existingId) {
      const existing = paseo.agents.ref(existingId);
      const snapshot = await existing.refresh().catch(() => null);
      const agent = snapshot?.agent;
      const matchesProfile =
        (!agent?.provider || agent.provider === profile.provider) &&
        (!agent?.model || agent.model === profile.model);
      if (
        agent &&
        !agent.archivedAt &&
        !agent.lastError &&
        agent.status !== "closed" &&
        agent.status !== "error" &&
        matchesProfile
      ) {
        this.agentBindings.set(existingId, { runId: run.id, slot });
        await existing.send(prompt, {
          activeTurnBehavior: "queue",
          messageId: randomUUID(),
        });
        return existing;
      }
    }

    const agentId = randomUUID();
    this.agentBindings.set(agentId, { runId: run.id, slot });
    try {
      const created = await paseo.workspaces.ref(run.workspaceId).agents.create({
        agentId,
        background: true,
        config: buildSlotAgentConfig(profile, slot),
        title: `工厂｜${FACTORY_V2_SLOT_LABELS[slot]}·${run.title}`.slice(0, 60),
        labels: {
          [FACTORY_V2_RUN_LABEL]: run.id,
          [FACTORY_V2_SLOT_LABEL]: slot,
        },
        prompt,
        clientMessageId: randomUUID(),
      });
      if (created.id !== agentId) {
        this.agentBindings.delete(agentId);
        this.agentBindings.set(created.id, { runId: run.id, slot });
      }
      return created;
    } catch (error) {
      this.agentBindings.delete(agentId);
      throw error;
    }
  }

  private async syncPreviewIfNeeded(runId: string): Promise<void> {
    const current = this.runs.get(runId);
    if (!current || current.phase !== "review" || current.status !== "ready" || current.preview !== null) {
      return;
    }
    const settings = await this.readSettings();
    const preview = await this.hostChecks
      .syncHybridPreview({
        runId: current.id,
        cwd: current.cwd,
        settings,
        previewEnvId: current.previewEnvId,
      })
      .catch(
        (error): FactoryV2Preview => ({
          status: "failed",
          source: "local-host",
          url: null,
          note: `预览探测失败（不阻断验收）：${formatError(error).slice(0, 240)}`,
          updatedAt: this.now(),
        }),
      );
    await this.enqueue(runId, async () => {
      const latest = this.runs.get(runId);
      if (!latest || latest.phase !== "review" || latest.status !== "ready") return;
      await this.commitRun(recordPreview(latest, preview, this.now()));
    });
  }

  private async ensureWorktreeForBuild(
    run: FactoryRunV2,
    paseo: PaseoApi,
    isCurrent: () => boolean,
  ): Promise<FactoryRunV2 | null> {
    await this.enqueue(run.id, async () => {
      if (!isCurrent()) return;
      const latest = this.runs.get(run.id);
      if (!latest || latest.status !== "running") return;
      await this.commitRun(recordProgress(latest, "host", "worktree_preparing", "正在创建隔离工作树…", this.now()));
    });
    if (!isCurrent()) return null;

    const meta = this.worktreeMeta.get(run.id);
    const prepared = await this.prepareWorktreeImpl({
      projectId: run.projectId,
      title: run.title,
      baseBranch: meta?.baseBranch,
      paseo,
      runId: run.id,
    });
    if (!isCurrent()) return null;

    this.worktreeMeta.set(run.id, {
      projectCwd: prepared.projectCwd,
      isGitRepo: true,
      baseBranch: meta?.baseBranch,
      ownershipToken: prepared.ownershipToken,
      detectedCommands: prepared.verificationCommands,
    });

    return this.enqueue(run.id, async () => {
      if (!isCurrent()) return null;
      const latest = this.runs.get(run.id);
      if (!latest || latest.status !== "running") return null;
      return this.commitRun(
        attachWorktree(
          latest,
          {
            workspaceId: prepared.workspaceId,
            workspaceName: prepared.workspaceName,
            cwd: prepared.cwd,
            branch: prepared.branch,
            baseSha: prepared.baseSha,
          },
          this.now(),
        ),
      );
    });
  }

  private async notifyLeadAgent(run: FactoryRunV2, message: string, paseo: PaseoApi): Promise<void> {
    const leadId = run.leadAgentId;
    if (!leadId) return;
    const slotIds = Object.values(run.slotAgentIds ?? {});
    if (slotIds.includes(leadId)) return;
    try {
      const handle = paseo.agents.ref(leadId);
      const snap = await handle.refresh().catch(() => null);
      if (!snap?.agent || snap.agent.archivedAt || snap.agent.status === "closed") return;
      await handle.send(message, {
        activeTurnBehavior: "queue",
        messageId: randomUUID(),
      });
    } catch {
    }
  }

  private async runAutopilotDeliveryIfEnabled(
    runId: string,
    paseo: PaseoApi,
  ): Promise<boolean> {
    const current = this.runs.get(runId);
    if (
      !current ||
      !current.autopilot ||
      current.executionKind !== "git-code" ||
      current.phase !== "review" ||
      current.status !== "ready" ||
      (current.review?.blockers.length ?? 0) > 0
    ) {
      return false;
    }

    const token = this.currentTurnToken(runId);
    const isCurrent = () => !this.closed && this.currentTurnToken(runId) === token;
    const meta = this.worktreeMeta.get(runId);
    const settings = await this.readSettings();

    try {
      await this.enqueue(runId, async () => {
        if (!isCurrent()) return;
        const latest = this.runs.get(runId);
        if (!latest || latest.phase !== "review" || latest.status !== "ready") return;
        await this.commitRun(recordProgress(latest, "host", "pr_opening", "正在推送分支并创建 PR…", this.now()));
      });
      if (!isCurrent()) return false;

      const latestBeforePr = this.runs.get(runId);
      if (!latestBeforePr) return false;

      const pr = await this.openOrUpdatePrImpl({
        run: latestBeforePr,
        targetBranch: meta?.baseBranch ?? null,
        exec: this.exec,
      });
      if (!isCurrent()) return false;

      await this.enqueue(runId, async () => {
        if (!isCurrent()) return;
        const latest = this.runs.get(runId);
        if (!latest || latest.phase !== "review" || latest.status !== "ready") return;
        await this.commitRun(
          recordPrOpened(
            latest,
            { prUrl: pr.prUrl, prNumber: pr.prNumber, prPlatform: pr.platform },
            this.now(),
          ),
        );
      });

      await this.enqueue(runId, async () => {
        if (!isCurrent()) return;
        const latest = this.runs.get(runId);
        if (!latest || latest.phase !== "review" || latest.status !== "ready") return;
        await this.commitRun(recordProgress(latest, "host", "ci_waiting", "正在等待 PR CI 检查…", this.now()));
      });

      let ciStatus = await this.checkPrCiStatusImpl({
        platform: pr.platform,
        cwd: latestBeforePr.cwd,
        prNumber: pr.prNumber,
        branch: pr.branch,
        exec: this.exec,
      });
      let attempts = 1;
      while (ciStatus.state === "pending" && attempts < this.ciPollMaxAttempts && isCurrent()) {
        await new Promise((resolve) => setTimeout(resolve, this.ciPollIntervalMs));
        if (!isCurrent()) return false;
        ciStatus = await this.checkPrCiStatusImpl({
          platform: pr.platform,
          cwd: latestBeforePr.cwd,
          prNumber: pr.prNumber,
          branch: pr.branch,
          exec: this.exec,
        });
        attempts += 1;
      }
      if (!isCurrent()) return false;

      if (ciStatus.state === "failed") {
        const latestForCi = this.runs.get(runId);
        if (latestForCi && latestForCi.reworkRound < latestForCi.maxRework) {
          await this.enqueue(runId, async () => {
            if (!isCurrent()) return;
            const latest = this.runs.get(runId);
            if (!latest || latest.phase !== "review" || latest.status !== "ready") return;
            await this.commitRun(requeueForCiFailure(latest, ciStatus.summary, this.now()));
          });
          return true;
        }
        await this.enqueue(runId, async () => {
          const latest = this.runs.get(runId);
          if (!latest || latest.phase !== "review" || latest.status !== "ready") return;
          await this.commitRun(
            recordProgress(latest, "host", "ci_failed", `${ciStatus.summary}（已达自动返工上限，请人工处理）`, this.now()),
          );
        });
        return false;
      }

      if (ciStatus.state === "pending") {
        await this.enqueue(runId, async () => {
          const latest = this.runs.get(runId);
          if (!latest || latest.phase !== "review" || latest.status !== "ready") return;
          await this.commitRun(recordProgress(latest, "host", "ci_timeout", "CI 等待超时，已停留在待合并状态", this.now()));
        });
        return false;
      }

      const latestReady = this.runs.get(runId);
      if (!latestReady || !latestReady.autoMergePr || !settings.autoMergePr) {
        void this.notify({
          title: "软件工厂｜PR 已就绪待合并",
          body: `「${latestBeforePr.title}」CI 与独立评审已全部通过：${pr.prUrl ?? pr.branch}`,
          key: `factory-v2-pr-ready:${runId}:${latestReady?.revision ?? 0}`,
          open: { type: "workspace", workspaceId: latestBeforePr.workspaceId },
        });
        return false;
      }

      await this.enqueue(runId, async () => {
        if (!isCurrent()) return;
        const latest = this.runs.get(runId);
        if (!latest || latest.phase !== "review" || latest.status !== "ready") return;
        await this.commitRun(recordProgress(latest, "host", "pr_merging", "CI 与评审通过，正在自动合并并清理现场…", this.now()));
      });
      if (!isCurrent()) return false;

      const delivery = await this.mergePrAndCleanupImpl({
        run: latestReady,
        platform: pr.platform,
        prNumber: pr.prNumber,
        prUrl: pr.prUrl,
        projectCwd: meta?.projectCwd ?? null,
        targetBranch: meta?.baseBranch ?? null,
        mergeMethod: settings.prMergeMethod,
        deleteRemoteBranch: settings.deleteRemoteBranchOnMerge,
        cleanupWorktree: settings.cleanupWorktreeOnFinish,
        releasePreview: settings.releasePreviewOnFinish,
        onReleasePreview: () => this.hostChecks.releaseRunPreview(runId),
        ownershipToken: meta?.ownershipToken ?? null,
        paseo,
        exec: this.exec,
        now: this.now,
      });

      const completed = await this.enqueue(runId, async () => {
        const latest = this.runs.get(runId);
        if (!latest || latest.phase !== "review" || latest.status !== "ready") return null;
        return this.commitRun(completeDelivery(latest, latest.revision, delivery, this.now()));
      });

      if (completed) {
        void this.notify({
          title: "软件工厂｜已全自动合并并清理",
          body: `「${completed.title}」${delivery.summary}`,
          key: `factory-v2-autopilot-done:${completed.id}`,
        });
        const reportLines = [
          `[软件工厂全自动交付完成] 「${completed.title}」已完成开发、验证、PR 评审合并与现场清理。`,
          ...(delivery.prUrl ? [`- PR：${delivery.prUrl}`] : []),
          `- 结果：${delivery.summary}`,
          ...(completed.stagingEnvName ? [`- 下一步：如需对外发布到 Staging（${completed.stagingEnvName}），请告诉我或调用 factory_deploy_staging(runId="${completed.id}")。`] : []),
        ];
        void this.notifyLeadAgent(completed, reportLines.join("\n"), paseo);
      }
      return false;
    } catch (error) {
      const detail = formatError(error);
      await this.enqueue(runId, async () => {
        const latest = this.runs.get(runId);
        if (!latest || latest.phase !== "review" || latest.status !== "ready") return;
        await this.commitRun(
          recordProgress(latest, "host", "autopilot_paused", `自动 PR/合并阶段暂停（已保留改动供人工处理）：${detail.slice(0, 240)}`, this.now()),
        );
      });
      void this.notify({
        title: "软件工厂｜自动合并暂停",
        body: `「${current.title}」自动 PR/合并遇到阻拦：${detail.slice(0, 140)}`,
        key: `factory-v2-autopilot-pause:${runId}:${current.revision}`,
        open: { type: "workspace", workspaceId: current.workspaceId },
      });
      return false;
    }
  }

  private async driveRun(runId: string, paseo: PaseoApi): Promise<void> {
    while (!this.closed) {
      let current = this.runs.get(runId);
      if (!current || current.status !== "running" || !current.activeSlot) {
        if (current && current.phase === "review" && current.status === "ready") {
          if (current.preview === null) {
            await this.syncPreviewIfNeeded(runId);
          }
          const requeued = await this.runAutopilotDeliveryIfEnabled(runId, paseo);
          if (requeued) continue;
        }
        return;
      }

      const slot = current.activeSlot;
      const expectedTool = expectedToolForSlot(slot);
      const token = this.currentTurnToken(runId);
      const isCurrent = () => !this.closed && this.currentTurnToken(runId) === token;
      const turnAbort = new AbortController();
      this.turnAborts.set(runId, turnAbort);

      try {
        if (
          current.phase === "build" &&
          slot === "builder" &&
          current.executionKind === "git-code" &&
          !current.worktreeIsolated
        ) {
          const attached = await this.ensureWorktreeForBuild(current, paseo, isCurrent);
          if (!attached || !isCurrent()) return;
          current = attached;
        }

        const meta = this.worktreeMeta.get(runId);
        const detectedCommands =
          meta?.detectedCommands ?? (await this.detectCommandsImpl(current.cwd).catch(() => []));
        const settings = await this.readSettings();
        const previewEnv = resolveDockerEnvByRoleV2(settings, "preview", current.previewEnvId);
        const stagingEnv = resolveDockerEnvByRoleV2(settings, "staging", current.stagingEnvId);
        const prompt = buildSlotPrompt(current, slot, detectedCommands, previewEnv, stagingEnv);
        const tracker: SubmissionTracker = { slot, expectedTool, received: false };
        this.pendingSubmissions.set(runId, tracker);

        await this.enqueue(runId, async () => {
          if (!isCurrent()) return;
          const latest = this.runs.get(runId);
          if (!latest || latest.status !== "running" || latest.activeSlot !== slot) return;
          await this.commitRun(
            recordProgress(latest, slot, "slot_started", progressDetailForSlot(slot, latest.reworkRound), this.now()),
          );
        });
        if (!isCurrent()) return;

        const agent = await this.resolveOrCreateSlotAgent(current, slot, prompt, paseo);
        if (!isCurrent()) return;

        this.agentBindings.set(agent.id, { runId, slot });
        if (!tracker.received) {
          await this.enqueue(runId, async () => {
            if (!isCurrent() || tracker.received) return;
            const latest = this.runs.get(runId);
            if (!latest || latest.status !== "running" || latest.activeSlot !== slot) return;
            await this.commitRun(bindSlotAgent(latest, slot, agent.id, this.now()));
          });
        }

        let waitResult = await this.awaitAgentTurn(current, slot, agent, turnAbort.signal, isCurrent);
        await (this.runQueues.get(runId) ?? Promise.resolve()).catch(() => {});
        if (!isCurrent() || waitResult === null) return;

        if (!tracker.received && waitResult.status === "idle" && !waitResult.error) {
          const latestBeforeReminder = this.runs.get(runId);
          if (latestBeforeReminder?.status === "running" && latestBeforeReminder.activeSlot === slot) {
            await agent.send(buildReminderPrompt(slot, expectedTool), {
              activeTurnBehavior: "queue",
              messageId: randomUUID(),
            });
            waitResult = await this.awaitAgentTurn(latestBeforeReminder, slot, agent, turnAbort.signal, isCurrent);
            await (this.runQueues.get(runId) ?? Promise.resolve()).catch(() => {});
            if (!isCurrent() || waitResult === null) return;
          }
        }

        if (this.pendingSubmissions.get(runId) === tracker) {
          this.pendingSubmissions.delete(runId);
        }

        if (!tracker.received) {
          const failureReason =
            waitResult.status !== "idle" || waitResult.error
              ? waitResult.error || `岗位会话异常结束（${waitResult.status}）`
              : `「${FACTORY_V2_SLOT_LABELS[slot]}」未调用结构化工具 ${expectedTool}，已停止并可重试`;
          await this.enqueue(runId, async () => {
            if (!isCurrent()) return;
            const latest = this.runs.get(runId);
            if (!latest || latest.status !== "running") return;
            await this.commitRun(failRun(latest, failureReason, this.now()));
          });
          return;
        }
      } catch (error) {
        this.pendingSubmissions.delete(runId);
        if (!isCurrent()) return;
        await this.enqueue(runId, async () => {
          if (!isCurrent()) return;
          const latest = this.runs.get(runId);
          if (!latest || latest.status !== "running") return;
          await this.commitRun(failRun(latest, formatError(error), this.now()));
        });
        return;
      } finally {
        if (this.turnAborts.get(runId) === turnAbort) {
          this.turnAborts.delete(runId);
        }
      }
    }
  }
}
