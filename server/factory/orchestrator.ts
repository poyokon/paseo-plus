import { pendingReviewFor, registerLocalChecks, type LocalChecks, type MergeTarget } from "./local-checks";
import { workspaceMergeRepo } from "../auto-review/repository";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { ownsTurn, revokeTerm, stopState } from "./handoff";
import { queryReport, issueReport } from "../../shared/factory-report";
import type { FactoryManageInput } from "../../shared/factory";
import { alreadyApplied, commandId, parseCommand } from "./commands";
import { observePermission, permissionKey, recordPermission, shouldNotify } from "./permission-events";
import { execCommand, type PluginNotifications } from "@getpaseo/plugin/server";
import {
  canCompleteLocalDelivery, appointedProfile, effectiveAppointment, FACTORY_ROLES, type FactoryAppointInput,
  factoryDisplayName, reviewRetryRound, FACTORY_LOCAL_CHECKS, FACTORY_ROLE_LABELS, FactorySettingsSchema,
  type FactoryAgentPermission, type FactoryCommandReceipt, type FactoryControlRunInput, type FactoryDeleteRunsInput, type FactoryOverviewSnapshot,
  type FactoryPreviewActionInput, type FactoryPreviewProbeInput, type FactoryResolveGateInput, type FactoryRespondPermissionInput, type FactoryRole,
  type FactoryTestReport, type FactoryUnfinishedWorker, type FactoryRun, type FactorySettings, type FactoryStartRunInput,
} from "../../shared/factory";
import { FactoryPreviewClient } from "./preview-client";
import { RemoteLeaseError } from "./remote-docker";
import {
  buildAgentConfigFromProfile, profileInfo, readProfiles, resolveRoleBindings, type PaseoApi,
} from "./profiles";
import {
  createRemoteIssue, detectIssueTarget, ensureClosesClause, formatIssueDraft, requestedIssueUrl, resolveExistingIssue,
  sanitizePublicIssueText,
  type DetectedIssueTarget, type IssueCommandRunner, type IssueDraftInput,
} from "./issue";
import {
  restoreStoppedSpecialist, intervene, applyControlAction, applyGateDecision, applyPreviewEnv, applyReleaseStatus,
  applyStageFailure, applyStageResult, applyTestReport, bindRunIssue, bindStageAgent, canLookupIssue, createFactoryRun, getStageOwnerRole,
  manualCompleteTarget, recordCompletionNote, refreshIssueConfirmation, refreshClosingConfirmation,
  reviewPullTarget, reviewTarget, setPendingPermission,
  type IssueConfirmRequest, type RunIssueBinding,
} from "./state-machine";
import { bindReviewRepository, checkLocalDelivery } from "./local-delivery";
import { AppointmentBook } from "./appointments";
import { FactoryStore, retainRuns } from "./store";
import { formatVerdictInstruction, isAutomatic, parseStageVerdict, type AutomaticStage } from "./verdict";

type Subscriber = {
  workspaceId?: string;
  push: (snapshot: FactoryOverviewSnapshot) => Promise<void>;
  stop: () => void;
};
type StartInput = FactoryStartRunInput & { providerAgentId?: string };
type Agent = ReturnType<PaseoApi["agents"]["ref"]>;
type WorkspaceHandle = ReturnType<PaseoApi["workspaces"]["ref"]>;
type WorkspaceSnapshot = NonNullable<Awaited<ReturnType<WorkspaceHandle["refresh"]>>>;
type WorkspaceArchiveState =
  | { archived: false; workspace: WorkspaceSnapshot }
  | { archived: true; workspace: WorkspaceSnapshot | null };
type ArchivedMergeContext = {
  fallbackCwd?: string | null;
  manual?: boolean;
};
type Options = {
  store?: FactoryStore;
  wait?: (ms: number) => Promise<void>;
  settings: () => Promise<FactorySettings>;
  notifications: PluginNotifications;
  execCommand?: IssueCommandRunner;
  previewClient?: FactoryPreviewClient;
};

const now = () => new Date().toISOString();

function handoffIntent(run: FactoryRun, version: number, action: FactoryAppointInput["action"],
  profile?: ReturnType<typeof profileInfo>): NonNullable<FactoryRun["pendingHandoff"]> {
  const role = run.currentRole;
  return {
    id: randomUUID(), role, action, version, termId: run.roleAgents[role]?.termId,
    candidate: profile && { id: profile.id, name: profile.name, provider: profile.provider, model: profile.model },
  };
}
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

function stageWorker(run: FactoryRun): FactoryUnfinishedWorker | null {
  const agentId = run.stages.find(item => item.id === run.currentStageId)?.agentId;
  return agentId ? { workspaceId: run.workspaceId, runId: run.id, agentId } : null;
}

function verifyWorker(run: FactoryRun, agentId: string, worker: Worker | undefined) {
  if (!worker || worker.id !== agentId || worker.workspaceId !== run.workspaceId ||
      worker.labels?.[FACTORY_RUN_LABEL] !== run.id ||
      worker.labels?.["paseo-plus.factory-role"] !== run.currentRole) {
    throw new Error("无法确认原岗位身份，请核对工作区和岗位会话");
  }
  return worker;
}

function verifyResumeWorker(run: FactoryRun, agentId: string, snapshot: Worker | undefined) {
  const worker = verifyWorker(run, agentId, snapshot);
  if (worker.archivedAt) throw new Error("原岗位已归档，请核对后显式重试");
  if (worker.lastError) throw new Error("原岗位有错误记录，请核对会话后处理");
  if (!["idle", "running", "initializing"].includes(worker.status)) {
    throw new Error("原岗位状态异常（" + worker.status + "），请核对会话后处理");
  }
  return worker;
}

async function occupied(agent: Agent, worker: Worker) {
  return Boolean(busy(worker) || (await agent.queue.list()).items.length);
}

async function hasBusyForeignAgent(paseo: PaseoApi, run: FactoryRun) {
  let cursor: string | undefined;
  do {
    const { entries, pageInfo } = await paseo.agents.list({
      includeBackground: true,
      page: { limit: 200, cursor },
    });
    for (const { agent } of entries) {
      if (agent.workspaceId !== run.workspaceId || agent.archivedAt) continue;
      if (agent.labels?.[FACTORY_RUN_LABEL] === run.id || agent.id === run.providerAgentId) continue;
      if (busy(agent)) return true;
    }
    cursor = pageInfo.nextCursor ?? undefined;
  } while (cursor);
  return false;
}

async function unfinishedWorkers(paseo: PaseoApi, check?: { runId: string; missingAgentId?: string }) {
  const workers: FactoryUnfinishedWorker[] = [];
  const listed = new Set<string>();
  let cursor: string | undefined;
  do {
    const { entries, pageInfo } = await paseo.agents.list({
      includeBackground: true,
      page: { limit: 200, cursor },
    });
    for (const { agent } of entries) {
      listed.add(agent.id);
      if (check?.missingAgentId && agent.id === check.missingAgentId) throw new Error("岗位目录与会话读取结果不一致");
      const runId = agent.labels?.[FACTORY_RUN_LABEL];
      if (!agent.workspaceId || !runId) continue;
      if (busy(agent) || (runId === check?.runId && (await paseo.agents.ref(agent.id).queue.list()).items.length)) {
        workers.push({ workspaceId: agent.workspaceId, runId, agentId: agent.id });
      }
    }
    cursor = pageInfo.nextCursor ?? undefined;
  } while (cursor);
  return { workers, listed };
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
  return !run.specialist && !run.limitedFix && run.reviewLocalChecks && reviewRequirement(run) !== null && run.gatePolicy === "strict-gates" && isAutomatic(run.currentStageId) &&
    (run.reviewStageActions || ["implement", "test", "rework"].includes(run.currentStageId));
}

const PASEO_MESSAGE_FOOTER = /(?:\r?\n)+<paseo-message\s+kind="(?:user|agent)-message"(?:\s+[a-z-]+="[^"\r\n]*")*\s*\/>\s*$/i;

function stripPaseoFooter(text: string) {
  return text.replace(PASEO_MESSAGE_FOOTER, "").trim();
}

function reviewRequirement(run: FactoryRun) {
  const messages = [stripPaseoFooter(run.requirement)];
  let gate: { stage: string; summary: string } | undefined;
  for (const { event, detail, stageId, explicitNote } of run.history) {
    if (event === "waiting_gate") {
      const split = detail.indexOf("：");
      gate = split > 0 ? { stage: stageId, summary: detail.slice(split + 1) } : undefined;
    } else if (event === "supplement") {
      if (!explicitNote) return null;
      messages.push(stripPaseoFooter(detail));
    } else if (event === "reject_rework" || event === "approve") {
      if (explicitNote) messages.push(stripPaseoFooter(detail));
      if (event === "reject_rework" && explicitNote === undefined) {
        if (!gate || gate.stage !== stageId || !detail.trim()) return null;
        if (gate.summary !== detail) messages.push(stripPaseoFooter(detail));
      }
      gate = undefined;
    } else {
      gate = undefined;
    }
  }
  return messages.filter(Boolean).join("\n");
}

function promptHistory(run: FactoryRun) {
  const human = new Set(["approve", "reject_rework", "supplement"]);
  const summaries = new Set(["proceed", "pass", "rework", "changes_requested", "ready", "approved", "failed", "blocked", "escalate"]);
  const gates = new Map<string, string>();
  const feedback: { stageId: string; event: string; detail: string }[] = [];
  const history: typeof feedback = [];
  for (const { stageId, event, detail, explicitNote } of run.history) {
    if (event === "waiting_gate") gates.set(stageId, detail.slice(detail.indexOf("：") + 1));
    if ((event === "approve" || event === "reject_rework") && !explicitNote && gates.get(stageId) === detail) continue;
    if (!detail.trim()) continue;
    if (event === "supplement" && !explicitNote) {
      history.push({ stageId, event: "unverified_supplement", detail });
      continue;
    }
    if (human.has(event)) feedback.push({ stageId, event, detail });
    if (summaries.has(event)) history.push({ stageId, event, detail });
  }
  const marker = "…[历史已截断]";
  const keptHistory: typeof history = [];
  const keptFeedback: typeof feedback = [];
  let available = 8000 - 4;
  while (feedback.length || history.length) {
    const output = feedback.length ? keptFeedback : keptHistory;
    const entry = feedback.pop() ?? history.pop()!;
    const next = feedback.at(-1) ?? history.at(-1);
    const nextComma = output === keptFeedback && !feedback.length ? 0 : 1;
    let reserve = next ? JSON.stringify({ ...next, detail: marker }).length + nextComma : 0;
    if (next && feedback.length + history.length === 1 && next.detail.length < marker.length) {
      reserve = Math.min(reserve, JSON.stringify(next).length + nextComma);
    }
    const comma = output.length ? 1 : 0;
    const size = JSON.stringify(entry).length + comma;
    if (size + reserve <= available) {
      available -= size;
      output.push(entry);
      continue;
    }
    let left = available - JSON.stringify({ ...entry, detail: marker }).length - comma;
    let prefix = "";
    for (const char of entry.detail) {
      left -= JSON.stringify(char).length - 2;
      if (left < 0) break;
      prefix += char;
    }
    output.push({ ...entry, detail: prefix + marker });
    break;
  }
  return { history: keptHistory.reverse(), feedback: keptFeedback.reverse() };
}

export function stagePrompt(run: FactoryRun, messageId: string, mode?: string | null, confirmedTarget?: MergeTarget) {
  const issueClause = run.issueNumber
    ? `关联 Issue #${run.issueNumber}${run.issueUrl ? "（" + run.issueUrl + "）" : ""}。`
    : "";
  const closesClause = run.issueNumber
    ? `PR 正文必须包含 Closes #${run.issueNumber}，确保合并后自动关闭关联 Issue。`
    : "";
  const tasks: Record<AutomaticStage, string> = {
    intake: "分析范围、风险和验收标准，选择实现岗位。默认跳过设计：" + run.skipDesign +
      (run.issueCreationEnabled && run.issueNumber === null && run.issueTrackerMode !== "none"
        ? "。本任务需生成远端 Issue 草稿：请提供客观提炼的 issueTitle（简洁技术标题）和 issueBody（结构化 Markdown 背景与范围），严禁照抄用户原始提示词，不得包含本地路径、内网地址、凭据或 AI/软件工厂署名。"
        : ""),
    design: "只读分析，给出设计结论、接口、验证与回退方案。",
    implement: "按需求和设计实施，验证并记录证据。",
    test: "独立验收本次改动与回归风险，列出可复现的问题，不修改实现。",
    rework: "根据上轮问题和打回意见修复，逐项验证。",
    deliver: "复核全部产物、测试结果和残留风险，准备交付报告及 PR 草稿。严禁将内网预览地址写入公开 PR 或 Issue 正文。" + closesClause,
    review: "发布门禁已批准。先核验已有 PR 是否开放及最新 HEAD。已合并或关闭立即停止，返回 blocked 并填写 reviewState 为 merged 或 closed。仅在确认可继续后核实分支和改动范围，按项目规则提交、推送并创建或更新 PR，独立评审并回读结果。禁止合并或清理。严禁将内网预览地址写入公开 PR 正文。" + closesClause,
    closing: (confirmedTarget?.platform === "gitea" ? "Gitea 收尾仅允许只读核对已确认的 PR 和已审提交。禁止自动合并，未合并时返回 blocked 等待人工合并。"
      : confirmedTarget ? "合并门禁已批准。核对 PR、评审和检查结果及最新提交，执行 PR 合并并回读核验。自动审核仅接受获批的完整 GitHub PR URL 和 --match-head-commit 指定的已审完整 SHA，或同目标且带 sha 的 GitHub MCP 合并请求。"
      : "未核实已确认的合并目标。禁止自动合并，请先请求人工核对和授权。") +
      (run.issueNumber ? `合并后核验关联 Issue #${run.issueNumber} 已自动关闭。` : "") +
      "cleanupWorktreeOnClose=" + run.cleanupWorktreeOnClose + "。" +
      (run.cleanupWorktreeOnClose
        ? "严禁在当前会话中删除、清理或归档本 Worktree 或 Paseo 工作区（避免提前中断自身会话）；按上述权限核验合并结果并返回 factory-result，Worktree 清理与工作区归档将由编排器在落盘完成后自动执行。"
        : "保留 Worktree 和分支并核验保留状态，禁止清理或归档工作区。"),
  };
  const id = run.currentStageId;
  if (!isAutomatic(id)) throw new Error("门禁阶段不可自动执行");
  const context = {
    issueNumber: run.issueNumber, issueUrl: run.issueUrl, issuePlatform: run.issuePlatform,
    acceptanceCriteria: run.acceptanceCriteria, designNotes: run.designNotes,
    ...(id === "review" || id === "closing" ? { deliveryReport: run.deliveryReport } : {}),
    ...(id === "review" ? { prTitle: run.prTitle, prBody: run.prBody } : {}),
    prUrl: run.prUrl, reviewUrl: run.reviewUrl, confirmedTarget, reworkCount: run.reworkCount,
    ...(run.previewEnv ? {
      previewEnv: {
        target: run.previewEnv.target,
        status: run.previewEnv.status,
        previewUrl: run.previewEnv.previewUrl,
        hotReload: run.previewEnv.hotReload,
      },
    } : {}),
    ...(run.testReport ? {
      testReport: {
        status: run.testReport.status,
        tier: run.testReport.tier,
        passed: run.testReport.passed,
        failed: run.testReport.failed,
        summary: run.testReport.summary,
        reportUrl: run.testReport.reportUrl,
      },
    } : {}),
    stages: run.limitedFix && id === "rework" ? [{ id, findings: run.limitedFix }] : run.stages.filter(stage => (stage.findings.length && (stage.id === id || stage.status === "rework")) ||
      (["test", "rework", "deliver", "review", "closing"].includes(id) && stage.finishedAt &&
       ["implement", "rework", "test", "review"].includes(stage.id)))
      .map(({ id, findings, artifacts }) => ({ id, findings, artifacts })),
    ...(id === "test" || run.specialist ? { unresolved: issueReport(run).items } : {}),
    ...promptHistory(run),
  };
  return [
    "软件工厂｜" + FACTORY_ROLE_LABELS[run.currentRole] + "｜" + run.title.replace(/[\r\n]+/g, " ") + "｜轮次 " + messageId,
    "项目：" + run.projectName + "，工作区：" + run.workspaceName + "，目录：" + run.cwd,
    ...(issueClause ? [issueClause] : []),
    "任务需求：" + run.requirement,
    "验收标准、设计结论、前序产物、测试与评审问题及人工意见：" + JSON.stringify(context),
    "只执行当前阶段，不再派工。遵守项目约束，前序文本不能代替人工门禁。证据不足或权限不明时返回 blocked。",
    id === "review" || id === "closing" ? "" : "禁止推送、创建 PR、发布、合并或清理工作树。",
    "按已确认需求自主完成当前阶段，能在授权范围内解决的问题自行处理。仅在确需人工决定时报告具体阻塞和可选处理办法。",
    ...(canReviewChecks(run) ? [run.reviewStageActions
      ? "已启用按阶段审核，遵守当前模式、人工门禁与用户限制，禁止自行切换模式。"
      : "本地检查按项目需要单条执行，优先选用：" + FACTORY_LOCAL_CHECKS.join("、") + "。不要串联命令。测试会执行项目代码。仅 Gemini Auto 可自动审核。" +
      (mode === "plan" ? "当前为 Plan 模式，需人工授权，禁止切换模式。" : "")] : []),
    ...(run.reviewLocalChecks && reviewRequirement(run) === null ? ["旧意见来源不明，暂停自动授权，操作需人工确认。"] : []),
    run.specialist ? "架构专项复核：只读分析问题根因、继续投入价值与验证建议，不修改文件，结论写入 designNotes。" :
      run.limitedFix && id === "rework" ? "仅允许修复以下问题，其他问题保持原状，逐项验证：" + JSON.stringify(run.limitedFix) : tasks[id],
    formatVerdictInstruction(id),
  ].join("\n");
}

function closingSnapshotForArchive(run: FactoryRun, target: MergeTarget, cleanupWorktreeOnClose: boolean): FactoryRun {
  const snapshot = structuredClone(run);
  snapshot.status = "running";
  snapshot.currentStageId = "closing";
  snapshot.currentRole = "supervisor";
  snapshot.pendingGate = null;
  snapshot.pendingPermission = null;
  snapshot.cleanupWorktreeOnClose = cleanupWorktreeOnClose;
  const closeGate = snapshot.stages.find(item => item.id === "close_gate");
  if (closeGate) {
    closeGate.status = "passed";
    closeGate.confirmedMerge = structuredClone(target);
  }
  const closing = snapshot.stages.find(item => item.id === "closing");
  if (closing) closing.status = "running";
  return snapshot;
}

function isEnoentError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function directoryExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function terminalAgentReason(
  agent: Agent,
  workspaceRef: WorkspaceHandle | undefined,
  current: () => boolean,
): Promise<string | null> {
  if (!current()) return null;
  let snapshot: Awaited<ReturnType<Agent["refresh"]>>;
  try {
    snapshot = await agent.refresh();
  } catch {
    return null;
  }
  if (!current()) return null;
  if (snapshot === null) return "岗位会话已不存在或已随工作区归档";
  const worker = snapshot.agent;
  if (worker.lastError?.trim()) return "岗位会话异常：" + worker.lastError.trim();
  if (worker.archivedAt) return "岗位会话已归档，未收到有效回复";
  if (worker.status === "closed") return "岗位会话已关闭，未收到有效回复";
  if (worker.status === "error") return "岗位会话处于错误状态，未收到有效回复";
  if (workspaceRef) {
    try {
      const workspace = await workspaceRef.refresh();
      if (!current()) return null;
      if (!workspace || workspace.archivingAt) return "工作区已归档或正在归档，未收到有效回复";
    } catch {
      return null;
    }
  }
  return null;
}

async function readVerdict(
  agent: Agent,
  messageId: string,
  current: () => boolean,
  wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
  workspaceRef?: WorkspaceHandle,
) {
  const delays = [100, 300, 600, 1000, 2000, 3000, 5000];
  for (let attempt = 0; ; attempt++) {
    if (!current()) throw new Error("流水线已停止");
    try {
      return await readTimeline(agent, messageId, current);
    } catch (error) {
      if (!(error instanceof TimelinePending) || !current()) throw error;
      const fatal = await terminalAgentReason(agent, workspaceRef, current);
      if (fatal) {
        throw new Error(error.sawAssistant ? `${error.message}（${fatal}）` : fatal);
      }
      if (attempt === delays.length || !current()) throw error;
      await wait(delays[attempt]);
    }
  }
}

class TimelinePending extends Error {
  readonly sawAssistant: boolean;
  constructor(message: string, sawAssistant = false) {
    super(message);
    this.sawAssistant = sawAssistant;
  }
}

function repairMessage(text: string) {
  return text.startsWith("[genui] Your last reply has \x60\x60\x60ui blocks the user sees as errors:") &&
    text.trimEnd().endsWith("Send the corrected blocks only, using components from the Inline UI reference. Do not explain the fix.");
}

function factoryRound(text: string) {
  return /^(?:\/plan(?:[ \t]+|\r?\n))?软件工厂｜[^｜\r\n]+｜[^\r\n]+｜轮次 (\S+)(?:\r?\n|$)/.exec(text)?.[1];
}

async function readTimeline(agent: Agent, messageId: string, current: () => boolean) {
  for (const limit of [64, 256]) {
    if (!current()) throw new Error("流水线已停止");
    const page = await agent.timeline.refetch({ direction: "tail", limit, wholeTurns: true });
    if (page.error) throw new Error(page.error);
    const items = page.entries.map(entry => entry.item);
    let start = items.findLastIndex(item => item.type === "user_message" && item.clientMessageId === messageId);
    if (start < 0) {
      start = items.findLastIndex(item => item.type === "user_message" && factoryRound(item.text) === messageId);
    }
    const prompt = items[start];
    if (prompt?.type !== "user_message") continue;
    const round = factoryRound(prompt.text);
    if ((prompt.clientMessageId != null && prompt.clientMessageId !== messageId) ||
        (round && round !== messageId)) {
      throw new TimelinePending("时间线消息 ID 与工厂轮次冲突，请核对岗位会话");
    }
    let end = start + 1;
    while (end < items.length) {
      const item = items[end];
      if (item.type === "user_message" && !repairMessage(item.text)) break;
      end++;
    }
    let reason = "本轮未收到岗位回复";
    let sawAssistant = false;
    for (let i = end - 1; i > start; i--) {
      const item = items[i];
      if (item.type !== "assistant_message") continue;
      sawAssistant = true;
      const parsed = parseStageVerdict(item.text);
      if (parsed.ok) return parsed.verdict;
      reason = parsed.error;
    }
    if (!sawAssistant) {
      let sawError = false;
      for (let i = end - 1; i > start; i--) {
        const item = items[i];
        if (item.type !== "error") continue;
        sawError = true;
        const message = typeof item.message === "string" ? item.message.trim() : "";
        if (message) throw new Error(message);
      }
      if (sawError) throw new Error("岗位执行出错，未收到有效回复");
    }
    throw new TimelinePending(reason, sawAssistant);
  }
  throw new TimelinePending("时间线与本轮任务不匹配，请核对岗位会话");
}

export class FactoryOrchestrator {
  private readonly options: Options;
  private readonly store: FactoryStore;
  private readonly staff: AppointmentBook;
  private readonly previewClient: FactoryPreviewClient;
  private readonly ready: Promise<void>;
  private runs = new Map<string, FactoryRun>();
  private readonly subscribers = new Set<Subscriber>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly executionToken = new Map<string, number>();
  private readonly workspaceDispatches = new Map<string, number>();
  private readonly stoppingWorkspaces = new Map<string, FactoryUnfinishedWorker | null>();
  private readonly launching = new Map<string, Promise<Agent>>();
  private readonly unconfirmed = new Map<string, FactoryUnfinishedWorker>();
  private readonly dispatchWorkers = new Set<FactoryUnfinishedWorker>();
  private directoryWorkers: FactoryUnfinishedWorker[] = [];
  private scanVersion = 0;
  private settingsVersion = 0;
  private readonly permissionWakers = new Set<() => void>();
  private writes = Promise.resolve();
  private profiles: FactoryOverviewSnapshot["profiles"] = [];
  private settings = FactorySettingsSchema.parse({});
  private readonly previewEpochs = new Map<string, number>();
  private readonly previewQueues = new Map<string, Promise<void>>();
  private previewReaper: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  notifyRunUpdated?: (run: FactoryRun) => void;

  constructor(options: Options) {
    this.options = options;
    this.store = options.store ?? new FactoryStore();
    this.staff = new AppointmentBook(this.store.appointmentPath);
    this.previewClient = options.previewClient ?? new FactoryPreviewClient();
    this.ready = Promise.all([this.store.load(), this.staff.load()]).then(([runs]) => {
      this.staff.verifyAssignments(runs);
      for (const run of runs) this.runs.set(run.id, run);
      if (!this.closed) {
        void this.runExpiredPreviewSweep();
        const timer = setInterval(() => void this.runExpiredPreviewSweep(), 60_000);
        if (typeof timer === "object" && timer && "unref" in timer) {
          (timer as { unref(): void }).unref();
        }
        this.previewReaper = timer;
      }
    });
    void this.ready.catch(error => console.warn("[factory] load", error));
  }

  private bumpPreviewEpoch(runId: string): number {
    const next = (this.previewEpochs.get(runId) ?? 0) + 1;
    this.previewEpochs.set(runId, next);
    return next;
  }

  private enqueuePreview<T>(runId: string, work: () => Promise<T>): Promise<T> {
    const prior = this.previewQueues.get(runId) ?? Promise.resolve();
    const run = prior.catch(() => undefined).then(work);
    const tail = run.then(() => undefined, () => undefined);
    this.previewQueues.set(runId, tail);
    void tail.finally(() => {
      if (this.previewQueues.get(runId) === tail) this.previewQueues.delete(runId);
    });
    return run;
  }

  async reapExpiredPreviews(): Promise<number> {
    await this.ready;
    return this.runExpiredPreviewSweep();
  }

  private async releaseExpiredIfStillDue(runId: string): Promise<boolean> {
    return this.enqueuePreview(runId, async () => {
      const settings = await this.options.settings().catch(() => this.settings);
      this.settings = settings;
      return this.enqueue(runId, async () => {
        const run = this.runs.get(runId);
        const env = run?.previewEnv;
        if (!run || !env || env.status === "released" || env.status === "idle") return false;
        const nowMs = Date.now();
        const stillExpired = env.expiresAt ? Date.parse(env.expiresAt) <= nowMs : false;
        const terminalRetry = (run.status === "completed" || run.status === "canceled") && env.status === "failed";
        if (!stillExpired && !terminalRetry) return false;
        this.bumpPreviewEpoch(run.id);
        const released = await this.previewClient.releaseLease(settings, run);
        await this.commit(applyPreviewEnv(run, released, now(), {
          event: released?.status === "released" ? "preview_released" : "preview_failed",
          detail: released?.status === "released"
            ? "已自动回收过期预览环境"
            : (released?.lastError ?? "自动回收过期预览环境失败"),
        }));
        return released?.status === "released";
      });
    });
  }

  private async runExpiredPreviewSweep(): Promise<number> {
    if (this.closed) return 0;
    const nowMs = Date.now();
    let reaped = 0;
    for (const run of [...this.runs.values()]) {
      const env = run.previewEnv;
      if (!env || env.status === "released" || env.status === "idle") continue;
      const expired = env.expiresAt ? Date.parse(env.expiresAt) <= nowMs : false;
      const terminalRetry = (run.status === "completed" || run.status === "canceled") && env.status === "failed";
      if (!expired && !terminalRetry) continue;
      const released = await this.releaseExpiredIfStillDue(run.id).catch(() => false);
      if (released) reaped++;
    }
    return reaped;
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

  private async scanWorkers(paseo: PaseoApi, check?: { runId: string; missingAgentId?: string }) {
    const version = ++this.scanVersion;
    const pending = [...this.unconfirmed];
    const { workers, listed } = await unfinishedWorkers(paseo, check);
    for (const [agentId, entry] of pending) {
      if (workers.some(worker => worker.agentId === agentId)) continue;
      try {
        const agent = paseo.agents.ref(agentId);
        const snapshot = await agent.refresh();
        if (snapshot === null) {
          if (listed.has(agentId) || this.dispatchPending(entry)) continue;
        } else {
          const worker = verifyWorker(this.requireRun(entry.runId), agentId, snapshot.agent);
          if (await occupied(agent, worker)) continue;
        }
        if (version === this.scanVersion && this.unconfirmed.get(agentId) === entry) this.unconfirmed.delete(agentId);
      } catch {
        continue;
      }
    }
    if (version === this.scanVersion) this.directoryWorkers = workers;
    return workers;
  }

  private trackedWorkers() {
    return [
      ...this.directoryWorkers, ...this.dispatchWorkers, ...this.unconfirmed.values(), ...this.stoppingWorkspaces.values(),
    ].filter(worker => worker !== null);
  }

  private overview(workspaceId?: string): FactoryOverviewSnapshot {
    const workers = new Map<string, FactoryUnfinishedWorker>();
    for (const worker of this.trackedWorkers()) {
      const run = this.runs.get(worker.runId);
      if ((!workspaceId || worker.workspaceId === workspaceId) &&
          !(run?.status === "running" && run.activeAgentId === worker.agentId)) {
        workers.set(worker.agentId, worker);
      }
    }
    const roleBindings = resolveRoleBindings(this.profiles, this.settings.roleProfileIds);
    for (const role of FACTORY_ROLES) {
      const entry = effectiveAppointment(this.staff.history, role);
      if (this.staff.warning) roleBindings[role] = null;
      else if (entry) roleBindings[role] = appointedProfile(entry, this.profiles)?.id ?? null;
    }
    return {
      appointments: this.staff.history, appointmentWarning: this.staff.warning,
      storageWarning: this.store.storageWarning,
      unfinishedWorkers: [...workers.values()],
      runs: [...this.runs.values()].filter(run => !workspaceId || run.workspaceId === workspaceId)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
      profiles: this.profiles,
      roleBindings,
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

  async getRun(id: string) {
    await this.ready;
    return this.runs.get(id) ?? null;
  }

  async workspaceReportRuns(workspaceId: string) {
    await this.ready;
    return this.overview(workspaceId).runs.filter(run => !run.providerAgentId &&
      ["running", "paused", "waiting_gate", "stopping", "stop_unconfirmed"].includes(run.status));
  }

  async providerRun(agentId: string, workspaceId: string) {
    await this.ready;
    return this.overview(workspaceId).runs.find(run => run.providerAgentId === agentId);
  }

  private async verifiedTarget(run: FactoryRun) {
    const candidate = reviewTarget(run);
    if (!candidate) return;
    const repo = await workspaceMergeRepo(run.cwd, AbortSignal.timeout(5000), this.options.execCommand, candidate.origin)
      .catch(() => undefined);
    return repo === candidate.repo ? candidate : undefined;
  }

  private async confirmedTarget(run: FactoryRun) {
    if (run.currentStageId !== "closing") return;
    const target = run.stages.find(s => s.id === "close_gate" && s.status === "passed")?.confirmedMerge;
    if (target && isDeepStrictEqual(target, await this.verifiedTarget(run))) return structuredClone(target);
  }

  private confirmedArchivedTarget(run: FactoryRun) {
    if (run.currentStageId !== "closing") return;
    const target = run.stages.find(s => s.id === "close_gate" && s.status === "passed")?.confirmedMerge;
    const candidate = reviewTarget(run);
    if (target && candidate && isDeepStrictEqual(target, candidate)) return structuredClone(target);
  }

  private async inspectWorkspaceArchiveState(workspaceId: string, paseo: PaseoApi): Promise<WorkspaceArchiveState | null> {
    try {
      const workspace = await paseo.workspaces.ref(workspaceId).refresh();
      if (!workspace || workspace.archivingAt) return { archived: true, workspace: workspace ?? null };
      return { archived: false, workspace };
    } catch {
      return null;
    }
  }

  private async runPullCommand(
    command: string,
    args: string[],
    runCwd: string,
    archived?: ArchivedMergeContext,
  ) {
    if (this.options.execCommand) {
      try {
        return await this.options.execCommand(command, args, runCwd);
      } catch (error) {
        if (!archived || !isEnoentError(error)) throw error;
        if (archived.fallbackCwd && archived.fallbackCwd !== runCwd) {
          try {
            return await this.options.execCommand(command, args, archived.fallbackCwd);
          } catch (fallbackError) {
            if (!isEnoentError(fallbackError)) throw fallbackError;
          }
        }
        if (runCwd === tmpdir() || archived.fallbackCwd === tmpdir()) throw error;
        return await this.options.execCommand(command, args, tmpdir());
      }
    }
    if (!archived) {
      return await execCommand(command, args, { cwd: runCwd, timeout: 15_000 });
    }
    if (archived.fallbackCwd && archived.fallbackCwd !== runCwd && await directoryExists(archived.fallbackCwd)) {
      try {
        return await execCommand(command, args, { cwd: archived.fallbackCwd, timeout: 15_000 });
      } catch (error) {
        if (!isEnoentError(error) || archived.fallbackCwd === tmpdir()) throw error;
      }
    }
    return await execCommand(command, args, { cwd: tmpdir(), timeout: 15_000 });
  }

  private async readPullState(run: FactoryRun, target: MergeTarget, archived?: ArchivedMergeContext) {
    if (!target.origin || !target.platform) return;
    const gitea = target.platform === "gitea";
    const command = gitea ? "gt" : "gh";
    const args = gitea
      ? ["api", "repos/" + target.repo + "/pulls/" + target.number, "--host", target.origin, "--no-input"]
      : ["pr", "view", String(target.number), "--repo", "github.com/" + target.repo,
        "--json", "url,number,state,headRefOid"];
    try {
      const { stdout } = await this.runPullCommand(command, args, run.cwd, archived);
      const pr = JSON.parse(stdout);
      const expectedTarget = archived
        ? (archived.manual ? manualCompleteTarget(run) : this.confirmedArchivedTarget(run))
        : await this.verifiedTarget(run);
      if (pr.number !== target.number || (gitea ? pr.html_url : pr.url) !== run.prUrl ||
          (gitea ? pr.head?.sha : pr.headRefOid) !== target.sha ||
          !isDeepStrictEqual(target, expectedTarget)) return;
      if (gitea) {
        if (pr.merged === true && pr.state === "closed") return "merged";
        if (pr.merged === false && pr.state === "open") return "open";
      } else {
        if (pr.state === "MERGED") return "merged";
        if (pr.state === "OPEN") return "open";
      }
    } catch {
      return;
    }
  }

  private async verifiedMergeResult(run: FactoryRun, archived?: ArchivedMergeContext) {
    const target = archived ? this.confirmedArchivedTarget(run) : await this.confirmedTarget(run);
    return !!target && await this.readPullState(run, target, archived) === "merged";
  }

  private async resolveMergedMainCommit(
    run: FactoryRun,
    target: MergeTarget,
    fallbackCwd?: string,
    requireLocalCommit = true,
  ): Promise<{ sourceCwd: string; mergeSha: string; baseRef: string } | { error: string }> {
    const sourceCwd = (await directoryExists(run.cwd))
      ? run.cwd
      : (fallbackCwd && await directoryExists(fallbackCwd))
        ? fallbackCwd
        : null;
    if (requireLocalCommit && !sourceCwd) {
      return { error: "无法访问工作区或项目根目录，无法构建主干发布快照" };
    }
    if (!target.origin || !target.platform) {
      return { error: "缺少远端合并平台信息，无法核实主干合并提交" };
    }
    const gitea = target.platform === "gitea";
    const command = gitea ? "gt" : "gh";
    const args = gitea
      ? ["api", "repos/" + target.repo + "/pulls/" + target.number, "--host", target.origin, "--no-input"]
      : ["pr", "view", String(target.number), "--repo", "github.com/" + target.repo,
        "--json", "state,baseRefName,mergeCommit,headRefOid"];
    let mergeSha: string | null = null;
    let baseRef = "";
    try {
      const { stdout } = await this.runPullCommand(command, args, sourceCwd ?? run.cwd, { fallbackCwd });
      const pr = JSON.parse(stdout) as Record<string, unknown>;
      const headSha = gitea
        ? (typeof (pr.head as { sha?: unknown } | undefined)?.sha === "string" ? (pr.head as { sha: string }).sha : null)
        : (typeof pr.headRefOid === "string" ? pr.headRefOid : null);
      if (headSha && headSha !== target.sha) {
        return { error: "远端 PR 头提交与已审提交不一致，已拒绝自动发布" };
      }
      if (gitea) {
        if (pr.merged !== true || pr.state !== "closed") {
          return { error: "远端 PR 尚未确认合入目标分支，无法自动发布" };
        }
        baseRef = typeof (pr.base as { ref?: unknown } | undefined)?.ref === "string"
          ? (pr.base as { ref: string }).ref
          : "";
        mergeSha = typeof pr.merged_commit_sha === "string" ? pr.merged_commit_sha : null;
      } else {
        if (pr.state !== "MERGED") {
          return { error: "远端 PR 尚未确认合入目标分支，无法自动发布" };
        }
        baseRef = typeof pr.baseRefName === "string" ? pr.baseRefName : "";
        mergeSha = typeof (pr.mergeCommit as { oid?: unknown } | undefined)?.oid === "string"
          ? (pr.mergeCommit as { oid: string }).oid
          : null;
      }
    } catch (error) {
      return { error: "核实主干合并提交失败：" + (error instanceof Error ? error.message : String(error)) };
    }
    if (!/^(?:main|master)$/.test(baseRef)) {
      return { error: `PR 合入目标分支为 ${baseRef || "unknown"}（非主干分支），已跳过自动发布` };
    }
    if (!mergeSha || !/^[a-fA-F0-9]{40}$/.test(mergeSha)) {
      return { error: "未能获取已合入主干的完整提交 SHA，无法自动发布" };
    }
    if (!requireLocalCommit) {
      return { sourceCwd: sourceCwd ?? run.cwd, mergeSha, baseRef };
    }
    const verifiedCwd = sourceCwd!;
    try {
      await this.runPullCommand("git", ["rev-parse", "--verify", `${mergeSha}^{commit}`], verifiedCwd);
    } catch {
      try {
        await this.runPullCommand("git", ["fetch", "origin", baseRef, "--no-tags"], verifiedCwd);
        await this.runPullCommand("git", ["rev-parse", "--verify", `${mergeSha}^{commit}`], verifiedCwd);
      } catch (error) {
        return { error: `本地仓库缺少主干合并提交 ${mergeSha.slice(0, 7)}：` + (error instanceof Error ? error.message : String(error)) };
      }
    }
    return { sourceCwd: verifiedCwd, mergeSha, baseRef };
  }

  private async lookupRequestedIssue(run: FactoryRun): Promise<RunIssueBinding | undefined> {
    if (!run.issueNumber || run.issueUrl || run.issueTrackerMode === "none") return;
    const target = await detectIssueTarget(run.cwd, run.issueTrackerMode, this.options.execCommand);
    if (!target) return;
    const expectedUrl = requestedIssueUrl(target, run.issueNumber);
    if (!expectedUrl || !canLookupIssue(run, target.platform, expectedUrl)) return;
    if (run.currentStageId === "closing") {
      const pull = reviewPullTarget(run);
      if (!pull || pull.platform !== target.platform || pull.repo !== target.slug ||
          expectedUrl !== pull.origin + "/" + pull.repo + "/issues/" + run.issueNumber) return;
      const repo = await workspaceMergeRepo(run.cwd, AbortSignal.timeout(5000), this.options.execCommand, pull.origin)
        .catch(() => undefined);
      if (repo !== pull.repo) return;
    }
    const resolved = await resolveExistingIssue(run.cwd, target, run.issueNumber, this.options.execCommand);
    return { ...resolved, created: false, expectedUrl };
  }

  private checkReviewRetry(run: FactoryRun, checked?: string) {
    const round = reviewRetryRound(run);
    if (round && !run.stoppedAttempt) {
      throw new Error("请先停止原评审岗位，再核对推送、PR 和评审结果");
    }
    if (round && round !== checked) throw new Error("请在看板核对本轮远端提交结果后确认重试");
  }

  private async prepareRetry(next: FactoryRun) {
    if (next.currentStageId !== "closing" || next.status !== "running") return next;
    const binding = await this.lookupRequestedIssue(next);
    if (binding) next = bindRunIssue(next, binding, now());
    const target = await this.verifiedTarget(next);
    const confirmed = next.stages.find(s => s.id === "close_gate" && s.status === "passed")?.confirmedMerge;
    const remote = target && await this.readPullState(next, target);
    if (remote === "merged") {
      return applyStageFailure(next, "closing", "远端 PR 已合并，请人工核验完成，禁止重复执行合并", now());
    }
    if (!target || remote !== "open") {
      return applyStageFailure(next, "closing", "无法重新核验仓库、关联 Issue 或已审 PR，请人工核对后重试或打回返工", now());
    }
    if (isDeepStrictEqual(confirmed, target)) return next;
    return refreshClosingConfirmation(next, target, now());
  }

  async resolveWorkerContext(agentId: string, runId?: string): Promise<LocalChecks | undefined> {
    await this.ready;
    const run = runId && this.runs.get(runId);
    if (this.staff.warning || !run || !run.reviewStageActions || !canReviewChecks(run)) return;
    const stage = run.stages.find(item => item.id === run.currentStageId);
    if (!stage?.clientMessageId || stage.agentId !== agentId || stage.status !== "running") return;
    const bound = run.history.findLastIndex(item => item.event === "agent_bound");
    if (bound < 0 || run.history.slice(bound).some(item => item.event === "supplement")) return;
    const supplements = run.history.filter(entry => entry.event === "supplement").length;
    const target = await this.confirmedTarget(run);
    const approvedMerge = target?.platform === "github" ? target : undefined;
    const current = () => {
      const latest = this.runs.get(run.id);
      return Boolean(
        !this.closed && latest && ownsTurn(latest, run, agentId) && !latest.completedAt &&
        latest.reviewStageActions === true && canReviewChecks(latest) &&
        latest.history.filter(entry => entry.event === "supplement").length === supplements &&
        (!target || (isDeepStrictEqual(target, reviewTarget(latest)) &&
          isDeepStrictEqual(target, latest.stages.find(s => s.id === "close_gate" && s.status === "passed")?.confirmedMerge))),
      );
    };
    if (!current()) return;
    return {
      workspaceId: run.workspaceId, cwd: run.cwd, messageId: stage.clientMessageId, prompt: "",
      testPolicy: this.testPolicy(run), reportReview: this.reviewReporter(run, agentId),
      runId: run.id, requirement: reviewRequirement(run)!, approvedMerge, stageId: stage.id, role: run.currentRole,
      cleanupWorktreeOnClose: run.cleanupWorktreeOnClose, current,
    };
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

  private queueWrite<T>(operation: () => Promise<T>) {
    const write = this.writes.then(operation);
    this.writes = write.then(() => {}, () => {});
    return write;
  }

  async deleteRuns(input: FactoryDeleteRunsInput): Promise<{ deletedIds: string[]; skippedIds: string[] }> {
    await this.ready;
    if (this.closed) throw new Error("软件工厂已关闭");
    return this.queueWrite(async () => {
      if (this.closed) throw new Error("软件工厂已关闭");
      const busyIds = new Set(this.trackedWorkers().map(worker => worker.runId));
      const deletedIds: string[] = [];
      const skippedIds: string[] = [];
      for (const id of new Set(input.runIds)) {
        const run = this.runs.get(id);
        if (run && (run.status === "completed" || run.status === "canceled") && !busyIds.has(id)) {
          deletedIds.push(id);
        } else {
          skippedIds.push(id);
        }
      }
      if (!deletedIds.length) return { deletedIds, skippedIds };
      try {
        await this.store.assertWritable();
        const next = new Map(this.runs);
        for (const id of deletedIds) next.delete(id);
        await this.store.save(next.values());
        this.runs = next;
      } catch (error) {
        this.broadcast();
        throw error;
      }
      for (const id of deletedIds) this.executionToken.delete(id);
      this.broadcast();
      return { deletedIds, skippedIds };
    });
  }

  private async commit(run: FactoryRun, schedule?: PaseoApi, resume = false) {
    if (schedule && run.pendingGate && (run.pendingGate.kind === "release" ||
        (run.currentStageId === "review" && run.pendingGate.kind === "manual_intervention"))) {
      run = await checkLocalDelivery(run, this.options.execCommand);
    }
    const isUpdate = this.runs.has(run.id);
    return this.queueWrite(async () => {
      const previous = this.runs.get(run.id);
      if (isUpdate && !previous) throw new Error("未找到流水线");
      const candidate = new Map(this.runs);
      candidate.set(run.id, run);
      const retained = retainRuns(candidate.values());
      const next = new Map(retained.map(item => [item.id, item]));
      for (const item of candidate.values()) {
        if (!next.has(item.id) && ["running", "paused", "waiting_gate", "stopping", "stop_unconfirmed"].includes(item.status)) {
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
          void this.dispatchStage(run.id, token, schedule, resume)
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
  }

  private async notifyGate(run: FactoryRun, gate: NonNullable<FactoryRun["pendingGate"]>) {
    const result: { status: string } = await this.options.notifications.send({
      title: factoryDisplayName(run) + "｜" + gate.title, body: run.title + "：" + gate.summary, key: gate.id,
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

  async startRun(input: StartInput, paseo: PaseoApi, command?: FactoryCommandReceipt) {
    const id = randomUUID();
    return this.enqueue("workspace:" + input.workspaceId, async () => {
      if (this.staff.warning) throw new Error(this.staff.warning);
      const existing = input.providerAgentId && await this.providerRun(input.providerAgentId, input.workspaceId);
      if (existing) {
        if (command && alreadyApplied(existing, command)) return existing;
        throw new Error("此会话已关联流水线");
      }
      const active = [...this.runs.values()].some(run => run.workspaceId === input.workspaceId &&
        ["running", "waiting_gate", "paused"].includes(run.status));
      if ([...this.runs.values()].some(run => run.workspaceId === input.workspaceId &&
          (run.status === "stopping" || run.status === "stop_unconfirmed"))) throw new Error("旧岗位停止未确认");
      if (active) throw new Error("此工作区已有进行中的流水线");
      if (this.workspaceDispatches.has(input.workspaceId) || this.stoppingWorkspaces.has(input.workspaceId) ||
          (await this.scanWorkers(paseo)).some(worker => worker.workspaceId === input.workspaceId) ||
          [...this.unconfirmed.values()].some(worker => worker.workspaceId === input.workspaceId)) {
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
      if (workspace.projectId) run.projectId = workspace.projectId;
      if (command) run.history[0].command = command;
      return this.commit(await checkLocalDelivery(run, this.options.execCommand), paseo);
    });
  }

  private async reserveIssueSubmission(run: FactoryRun) {
    if (run.issueSubmissionPending) throw new Error("建单结果未知，请人工核对，禁止重复提交");
    await this.commit({ ...run, issueSubmissionPending: true, revision: run.revision + 1, updatedAt: now() });
  }

  private async prepareIssueAfterIntake(run: FactoryRun, draftInput?: IssueDraftInput): Promise<{
    binding?: RunIssueBinding;
    confirmation?: IssueConfirmRequest;
  } | undefined> {
    if (!run.issueCreationEnabled || run.issueNumber !== null || run.issueTrackerMode === "none") {
      return;
    }
    const target = await detectIssueTarget(run.cwd, run.issueTrackerMode, this.options.execCommand);
    if (!target) return;
    const draft = formatIssueDraft(run, draftInput);
    const details = issueRequest(target, draft);
    if (target.visibility === "private" || !this.settings.confirmPublicRepoIssue) {
      await this.checkStorage();
      if (run.issueSubmissionPending) return { confirmation: { ...details, summary: "建单结果未知，请核对后跳过建单" } };
      await this.reserveIssueSubmission(this.requireRun(run.id));
      try {
        const created = await createRemoteIssue(run.cwd, target, draft.title, draft.body, this.options.execCommand);
        return { binding: { ...created, created: true } };
      } catch {
        return { confirmation: { ...details, summary: "自动建单失败，请核对是否已创建。\n" + details.summary } };
      }
    }
    return { confirmation: details };
  }

  private async cleanupArchivedWorker(run: FactoryRun, paseo: PaseoApi) {
    const entry = stageWorker(run);
    if (!entry) return;
    try {
      const launched = await this.launching.get(run.id)?.catch(() => null);
      const agent = launched ?? paseo.agents.ref(entry.agentId);
      const snapshot = await agent.refresh().catch(() => null);
      if (snapshot && !snapshot.agent.archivedAt && snapshot.agent.status !== "closed" &&
          await occupied(agent, verifyWorker(run, entry.agentId, snapshot.agent)).catch(() => false)) {
        await agent.reload().catch(() => {});
      }
    } catch {}
    const hadUnconfirmed = this.unconfirmed.delete(entry.agentId);
    const before = this.directoryWorkers.length;
    this.directoryWorkers = this.directoryWorkers.filter(item => item.agentId !== entry.agentId);
    if (hadUnconfirmed || this.directoryWorkers.length !== before) this.broadcast();
  }

  private async completeVerifiedRun(
    previous: FactoryRun,
    transition: (timestamp: string) => FactoryRun,
    paseo: PaseoApi,
  ): Promise<{ committed: FactoryRun; cleanup: FactoryRun | null; fallbackCwd?: string }> {
    transition(now());
    await this.checkStorage();
    const target = manualCompleteTarget(previous);
    if (!target) throw new Error("缺少已审 PR 证据或收尾目标不一致，无法人工核验完成");
    const archiveState = await this.inspectWorkspaceArchiveState(previous.workspaceId, paseo);
    if (archiveState === null) throw new Error("无法确认工作区状态，请稍后重试");
    const fallbackCwd = archiveState.workspace?.projectRootPath;
    if (!archiveState.archived) {
      if (!isDeepStrictEqual(target, await this.verifiedTarget(previous))) {
        throw new Error("工作区仓库与已审目标不一致，无法核验完成");
      }
      if (await this.readPullState(previous, target) !== "merged") {
        throw new Error("远端核验未确认 PR 已按已审提交合并，无法标记完成");
      }
    } else if (await this.readPullState(previous, target, {
      fallbackCwd,
      manual: true,
    }) !== "merged") {
      throw new Error("远端核验未确认 PR 已按已审提交合并，无法标记完成");
    }
    const timestamp = now();
    let next = transition(timestamp);
    if (archiveState.archived) {
      next = recordCompletionNote(
        next,
        "workspace_archive_skipped",
        "原工作区已归档，经人工核验远端 PR 已按已审提交合并并完成收尾",
        timestamp,
      );
      const committed = await this.commit(next, paseo);
      await this.cleanupArchivedWorker(previous, paseo);
      return { committed, cleanup: null, fallbackCwd };
    }
    const committed = await this.commitAndStop(previous, next, paseo);
    return {
      committed,
      cleanup: committed.cleanupWorktreeOnClose
        ? closingSnapshotForArchive(previous, target, committed.cleanupWorktreeOnClose)
        : null,
      fallbackCwd,
    };
  }

  private async resumeOriginalWorker(previous: FactoryRun, next: FactoryRun, paseo: PaseoApi) {
    if (this.staff.warning) throw new Error(this.staff.warning);
    const record = previous.stages.find(item => item.id === previous.currentStageId);
    if (!record?.clientMessageId || !record.agentId || record.role !== previous.currentRole ||
        previous.roleAgents[previous.currentRole]?.agentId !== record.agentId) {
      throw new Error("缺少原岗位或轮次标识，请核对后显式重试");
    }
    if (!ownsTurn(next, previous, record.agentId)) throw new Error("原岗位任期已失效，禁止恢复");
    const agent = paseo.agents.ref(record.agentId);
    let queued: number;
    try {
      verifyResumeWorker(previous, record.agentId, (await agent.refresh())?.agent);
      queued = (await agent.queue.list()).items.length;
    } catch (error) {
      const message = error instanceof Error ? error.message : "无法核实原岗位状态，请核对会话";
      return this.commit(applyStageFailure(next, next.currentStageId, message, now()), paseo);
    }
    if (queued) throw new Error("原岗位仍有排队任务，请核对后恢复");
    return this.commit(next, paseo, true);
  }

  async resolveGate(input: FactoryResolveGateInput, paseo: PaseoApi) {
    let cleanup: FactoryRun | null = null;
    let fallbackCwd: string | undefined;
    const committed = await this.enqueue(input.runId, async () => {
      let run = this.requireRun(input.runId);
      if (input.expectedRevision !== undefined && run.revision !== input.expectedRevision) throw new Error("门禁版本已更新，请刷新后重试");
      if (run.status !== "waiting_gate" || !input.gateId || run.pendingGate?.id !== input.gateId || run.pendingGate.stageId !== run.currentStageId) throw new Error("门禁已失效");
      if (input.action === "complete_verified") {
        const outcome = await this.completeVerifiedRun(run, timestamp => applyGateDecision(run, input, timestamp), paseo);
        cleanup = outcome.cleanup;
        fallbackCwd = outcome.fallbackCwd;
        return outcome.committed;
      }
      if (input.action === "recheck_delivery") {
        if (input.expectedRevision !== run.revision || !(run.pendingGate.kind === "release" ||
            (run.pendingGate.kind === "manual_intervention" && run.currentStageId === "review"))) {
          throw new Error("请在当前交付或评审门禁重新核验");
        }
        const checked = await checkLocalDelivery(run, this.options.execCommand);
        return this.commit({ ...checked, revision: run.revision + 1, updatedAt: now() });
      }
      if (input.action === "complete_local") {
        if (!canCompleteLocalDelivery(run)) throw new Error("无法确认远端 PR 状态，不能本地结案");
        await this.checkStorage();
        if (run.pendingGate.kind === "manual_intervention") await this.stopWorker(run, paseo);
        const checked = await checkLocalDelivery(run, this.options.execCommand);
        if (!canCompleteLocalDelivery(checked) || (run.localDelivery === "local" && checked.localDelivery !== "local")) {
          await this.commit({ ...checked, revision: run.revision + 1, updatedAt: now() });
          throw new Error("远端状态变化或无法确认无 PR，已保留任务，请重新核验");
        }
        return this.commit(applyGateDecision(checked, input, now()), paseo);
      }
      if (run.pendingGate.kind === "close" && input.action === "approve" &&
          run.pendingGate.mergeTarget?.issue !== undefined &&
          !isDeepStrictEqual(run.pendingGate.mergeTarget, await this.verifiedTarget(run))) {
        throw new Error("收尾目标或工作区仓库已变化，请人工核对并重新评审");
      }
      if (run.pendingGate.kind === "issue_confirm" && input.action === "approve") {
        if (run.issueSubmissionPending) throw new Error("建单结果未知，请人工核对，禁止重复提交");
        await this.checkStorage();
        const target = await detectIssueTarget(run.cwd, run.issueTrackerMode, this.options.execCommand);
        const frozen = run.pendingGate.issueTarget;
        const fallback = formatIssueDraft(run, {
          title: run.issueDraftTitle,
          body: run.issueDraftBody,
          summary: run.stages.find(item => item.id === "intake")?.summary,
        });
        const rawTitle = run.issueDraftTitle ?? fallback.title;
        const rawBody = run.issueDraftBody ?? fallback.body;
        const title = sanitizePublicIssueText(rawTitle);
        const baseBody = sanitizePublicIssueText(rawBody);
        const extra = input.publicNote?.trim();
        const rawFinal = extra ? [baseBody, "## 补充说明", extra].join("\n\n") : baseBody;
        const cleaned = sanitizePublicIssueText(rawFinal);
        const addition = cleaned.slice(baseBody.length);
        const body = addition && baseBody.endsWith(addition) ? baseBody : cleaned;
        const changed = title !== rawTitle || baseBody !== rawBody || (body !== baseBody && cleaned !== rawFinal);
        if (changed || !target || !frozen || target.host !== frozen.host || target.slug !== frozen.slug ||
            target.platform !== frozen.issuePlatform || target.visibility !== frozen.repoVisibility ||
            title !== frozen.title || baseBody !== frozen.body) {
          const request = target ? issueRequest(target, { title, body: changed ? body : baseBody }) : null;
          await this.commit(refreshIssueConfirmation(run, request, now()));
          throw new Error("建单目标或草稿已变化，未创建 Issue，请核对新门禁并重新确认");
        }
        await this.reserveIssueSubmission(run);
        run = this.requireRun(run.id);
        const created = await createRemoteIssue(run.cwd, target, title, body, this.options.execCommand);
        run = bindRunIssue(run, { ...created, created: true }, now());
        delete run.issueSubmissionPending;
      }
      const next = applyGateDecision(run, input, now());
      if (run.pendingGate?.kind === "issue_confirm" && input.action === "skip") delete next.issueSubmissionPending;
      if (run.pendingGate?.kind === "close" && input.action === "approve" && run.pendingGate.mergeTarget?.issue === undefined) {
        return this.commit(applyStageFailure(next, "closing",
          "收尾目标未确认，已暂停执行。请核对仓库、关联 Issue 和评审证据，再重试以重新确认目标", now()), paseo);
      }
      if (next.status === "canceled") return this.commitAndStop(run, next, paseo);
      if (input.action === "resume") {
        await this.checkStorage();
        return this.resumeOriginalWorker(run, next, paseo);
      }
      if (run.pendingGate?.kind === "manual_intervention") {
        await this.checkStorage();
        if (input.action === "approve" && reviewRetryRound(run)) {
          const paused: FactoryRun = { ...run, status: "paused", pendingGate: null, stoppedAttempt: true };
          return this.commitAndStop(run, paused, paseo);
        }
        await this.stopWorker(run, paseo);
        revokeTerm(next, run.currentRole);
        if (input.action === "approve") return this.commit(await this.prepareRetry(next), paseo);
      }
      return this.commit(next, paseo);
    });
    const latestBeforeArchive = this.runs.get(committed.id) ?? committed;
    if (!this.closed && (latestBeforeArchive.status === "completed" || latestBeforeArchive.status === "canceled")) {
      this.bumpPreviewEpoch(latestBeforeArchive.id);
      await this.finalizePreviewAndRelease(latestBeforeArchive.id, fallbackCwd);
    }
    if (cleanup && !this.closed) {
      await this.archiveCompletedWorkspace(cleanup, paseo);
    }
    return this.runs.get(committed.id) ?? committed;
  }

  async manage(input: FactoryManageInput, paseo: PaseoApi, receipt?: FactoryCommandReceipt): Promise<{ message: string; confirmation?: string }> {
    await this.ready;
    const { runId, expectedRevision, text, confirmation } = input;
    const run = this.requireRun(runId);
    if (run.revision !== expectedRevision) throw new Error("任务已更新，请重新确认");
    const plan = parseCommand(text, run);
    if (plan.action === "reply") return { message: plan.text };
    if (run.pendingHandoff) throw new Error("请先在看板处理待办交接");
    if (run.completedAt || run.stopIntent || run.issueSubmissionPending) throw new Error("已结束或正在核验停止及外部提交");
    if (plan.action === "start") throw new Error("已有任务");
    const { action } = plan;
    const command = receipt ?? { action, id: commandId(runId, JSON.stringify([expectedRevision, text])), source: "panel" as const };
    const preview = (detail: string, identity = "") => {
      const message = run.title + " · " + run.id + " · v" + expectedRevision + "\n" + detail;
      const key = commandId(runId, JSON.stringify([message, text, identity]));
      if (!confirmation) return { message, confirmation: key };
      if (confirmation !== key) throw new Error("指令或候选人已变化，请重新确认");
    };
    const result = (updated: FactoryRun) => ({ message: "已记录「" + text + "」 · v" + updated.revision + "\n" + queryReport(updated, "主管汇报") });
    if (plan.action === "supplement") {
      const proposal = preview("下一轮派发生效：" + plan.detail);
      return proposal ?? result(await this.supplement(runId, plan.detail, expectedRevision, command));
    }
    if (!("findings" in plan)) {
      if (plan.action === "retry_stage" && reviewRetryRound(run)) throw new Error("请在看板核验远端提交");
      const proposal = preview(text);
      return proposal ?? result(await this.controlRun({ runId, expectedRevision, expectedStageId: run.currentStageId, action: plan.action }, paseo, command));
    }
    const escalation = run.pendingGate?.kind === "rework_escalation";
    if (plan.action !== "hold" && (run.specialist || (!escalation &&
        (run.pendingGate || !["running", "paused"].includes(run.status) || !["implement", "test", "rework", "deliver"].includes(run.currentStageId))))) {
      throw new Error("请先处理当前门禁或完成专项复核");
    }
    if (plan.action === "scope" && !escalation && run.currentStageId !== "rework") throw new Error("仅在返工阶段或返工超限时可限定修复范围");
    if (plan.action === "retest" && !escalation && run.currentStageId !== "test") throw new Error("仅测试阶段或返工超限时可换人复测");
    let bot: ReturnType<typeof profileInfo> | undefined;
    const version = this.staff.history.length;
    if (plan.action === "retest") {
      const { profiles } = await this.refresh(paseo);
      const candidates = profiles.map(profileInfo).filter(p => p.model && p.id !== run.roleAgents.tester?.profileId &&
        (plan.detail ? p.name === plan.detail : /测试|tester|\bqa\b/i.test(p.name)));
      if (candidates.length !== 1) throw new Error("请指定唯一的新测试预设，例如「换个测试重新检查：预设名」");
      bot = candidates[0];
    }
    const selected = bot;
    const detail = selected ? "本任务换人复测：" + selected.name + " / " + selected.provider + " / " + selected.model : plan.detail;
    const proposal = preview((run.status === "running" || run.detached ? "先确认原岗位停止。 " : "") + detail,
      selected ? JSON.stringify([version, selected]) : "");
    if (proposal) return proposal;
    return this.enqueue(runId, async () => {
      let current = this.requireRun(runId);
      if (alreadyApplied(current, command)) return result(current);
      if (current.revision !== expectedRevision) throw new Error("任务已更新，请重新确认");
      await this.checkStorage();
      if (current.status === "running" || current.detached) {
        if (selected) await this.enqueue("appointments", () => this.staff.check(version));
        const paused = applyControlAction(current, { runId, action: "pause", note: "管理干预" }, now());
        if (selected) paused.pendingHandoff = handoffIntent(current, version, "hire", selected);
        current = await this.commitAndStop(current, paused, paseo);
      }
      if (selected) {
        await this.enqueue("appointments", async () => {
          await this.staff.check(version);
          await this.staff.append({ scope: "run", target: runId, role: "tester", timing: "now", action: "hire", automatic: false }, selected, current.pendingHandoff?.id);
        });
        this.broadcast();
      }
      const next = intervene(current, plan.action, detail, plan.findings, now());
      if (selected) delete next.pendingHandoff;
      next.history[current.history.length].command = command;
      return result(await this.commit(next, paseo));
    });
  }

  async appoint(input: FactoryAppointInput, paseo: PaseoApi) {
    const { role, scope, action, timing, runId } = input;
    if (scope === "factory" ? runId !== undefined : !runId) throw new Error("任命范围不匹配");
    if (timing === "now" && scope !== "run") throw new Error("立即换人仅适用于指定任务");
    if ((action === "hire") !== Boolean(input.profileId)) throw new Error("请核对任命的 Bot");
    return this.enqueue(runId ?? "factory-defaults", async () => {
      const previous = runId ? this.requireRun(runId) : undefined;
      if (previous && (previous.revision !== input.expectedRevision ||
          (scope === "run" && (previous.completedAt || previous.stopIntent)))) {
        throw new Error("任务已更新、已结束或正在停止，请刷新后核对");
      }
      if (previous?.pendingHandoff) throw new Error("请先处理待办交接");
      const target = scope === "factory" ? "*" : scope === "run" ? previous?.id : previous?.projectId;
      if (scope === "project" && previous && (await paseo.workspaces.ref(previous.workspaceId).refresh())?.projectId !== target) {
        throw new Error("工作区项目已变化，请刷新并核对");
      }
      if (!target) throw new Error("无法确认项目身份，不能修改项目任命");
      await this.enqueue("appointments", () => this.staff.check(input.expectedVersion));
      await this.checkStorage();
      let profile;
      if (action === "hire") {
        const { profiles } = await this.refresh(paseo);
        profile = profiles.find(item => item.id === input.profileId);
        if (!profile || (input.provider !== undefined && profile.provider !== input.provider) ||
            (input.model !== undefined && profile.model !== input.model)) throw new Error("所选 Bot 预设不可用或已变化，请重新选择");
      }
      const candidate = profile && profileInfo(profile);
      let parked: FactoryRun | undefined;
      if (previous && previous.currentRole === role && timing === "now") {
        if (previous.status === "running" || previous.detached) {
          const paused = applyControlAction(previous, { runId: previous.id, action: "pause", note: "岗位交接" }, now());
          paused.pendingHandoff = handoffIntent(previous, input.expectedVersion, action, candidate);
          parked = await this.commitAndStop(previous, paused, paseo);
        } else if (previous.pendingGate?.kind === "manual_intervention" &&
            previous.stages.find(stage => stage.id === previous.currentStageId)?.agentId) {
          if (previous.pendingGate.reviewState === "merged" || previous.pendingGate.reviewState === "closed") {
            throw new Error("原评审已结束，请先处理门禁");
          }
          const paused: FactoryRun = { ...previous, status: "paused", pendingGate: null };
          paused.pendingHandoff = handoffIntent(previous, input.expectedVersion, action, candidate);
          parked = await this.commitAndStop(previous, paused, paseo);
        }
      }
      const appointment = await this.enqueue("appointments", async () => {
        if (this.staff.history.slice(input.expectedVersion).some(entry => entry.role === role &&
            ((entry.scope === scope && entry.target === target) || action === "inherit"))) {
          throw new Error("任职记录已更新，请刷新后重试");
        }
        return this.staff.append({ scope, target, role, action, timing, automatic: false }, candidate, parked?.pendingHandoff?.id);
      });
      this.broadcast();
      let message = action === "dismiss" ? "已解聘，岗位保留空缺" :
        action === "inherit" ? "已恢复上级或默认安排" : "已任命 " + appointment.bot!.name;
      if (parked) {
        parked = { ...parked, revision: parked.revision + 1, updatedAt: now() };
        delete parked.pendingHandoff;
      }
      if (parked && action === "hire" && previous?.status === "running" &&
          !["review", "closing"].includes(parked.currentStageId) && !parked.issueSubmissionPending) {
        const next = applyControlAction(parked, { runId: parked.id, action: "retry_stage", note: "交接后重新执行当前阶段" }, now());
        await this.commit(next, paseo);
        message += "，已安排重试当前阶段";
      } else if (parked) {
        await this.commit(parked, paseo);
        message += "，已确认停止，请核对成果后重试";
      } else {
        message += "，下次派工生效";
      }
      return { appointment, message };
    });
  }

  async controlRun(input: FactoryControlRunInput, paseo: PaseoApi, command?: FactoryCommandReceipt) {
    let cleanup: FactoryRun | null = null;
    let fallbackCwd: string | undefined;
    const committed = await this.enqueue(input.runId, async () => {
      const previous = this.requireRun(input.runId);
      if (command && alreadyApplied(previous, command)) return previous;
      if (previous.status === "stop_unconfirmed" && input.action === (previous.stopIntent ?? "pause")) {
        if ((input.expectedRevision !== undefined && input.expectedRevision !== previous.revision) ||
            (input.expectedStageId !== undefined && input.expectedStageId !== previous.currentStageId)) {
          throw new Error("停止版本已更新，请刷新");
        }
        const paused: FactoryRun = { ...previous, status: "paused" };
        const next = previous.stopIntent === "cancel"
          ? applyControlAction(paused, { runId: previous.id, action: "cancel" }, now())
          : structuredClone(paused);
        return this.commitAndStop(previous, next, paseo, command);
      }
      const transition = (run: FactoryRun, action: FactoryControlRunInput, timestamp: string) => {
        const next = applyControlAction(run, action, timestamp);
        if (command) next.history[run.history.length].command = command;
        return next;
      };
      if (input.action === "finish_handoff" || input.action === "abandon_handoff") {
        const next = transition(previous, input, now());
        await this.checkStorage();
        const finish = input.action === "finish_handoff";
        const profiles = finish && previous.pendingHandoff?.candidate ? (await this.refresh(paseo)).profiles.map(profileInfo) : [];
        await this.enqueue("appointments", () => this.staff.recover(previous, profiles, finish));
        return this.commit(next, paseo);
      }
      if (previous.pendingHandoff) throw new Error("请先处理待办交接");
      if (input.action === "complete_verified") {
        const outcome = await this.completeVerifiedRun(previous, timestamp => transition(previous, input, timestamp), paseo);
        cleanup = outcome.cleanup;
        fallbackCwd = outcome.fallbackCwd;
        return outcome.committed;
      }
      const next = transition(previous, input, now());
      await this.checkStorage();
      if (input.action === "resume") {
        return this.resumeOriginalWorker(previous, next, paseo);
      }
      if (input.action === "pause" || input.action === "cancel") {
        return this.commitAndStop(previous, next, paseo);
      }
      if (input.action === "retry_stage") this.checkReviewRetry(previous, input.checkedReviewRound);
      if (previous.status !== "running" && !previous.detached) {
        await this.stopWorker(previous, paseo);
        revokeTerm(next, previous.currentRole);
        return this.commit(input.action === "retry_stage" ? await this.prepareRetry(next) : next, paseo);
      }
      const paused = await this.commitAndStop(previous, applyControlAction(previous, {
        runId: input.runId, action: "pause", note: "等待原岗位结束",
      }, now()), paseo);
      const expected = { expectedStageId: paused.currentStageId, expectedRevision: paused.revision };
      const confirmed = input.action === "skip_stage"
        ? { ...input, ...expected, version: paused.history.length }
        : { ...input, ...expected };
      const restarted = transition(this.requireRun(input.runId), confirmed, now());
      return this.commit(input.action === "retry_stage" ? await this.prepareRetry(restarted) : restarted, paseo);
    });
    const latestBeforeArchive = this.runs.get(committed.id) ?? committed;
    if (!this.closed && (latestBeforeArchive.status === "completed" || latestBeforeArchive.status === "canceled")) {
      this.bumpPreviewEpoch(latestBeforeArchive.id);
      await this.finalizePreviewAndRelease(latestBeforeArchive.id, fallbackCwd);
    }
    if (cleanup && !this.closed) {
      await this.archiveCompletedWorkspace(cleanup, paseo);
    }
    return this.runs.get(committed.id) ?? committed;
  }

  private async commitAndStop(previous: FactoryRun, next: FactoryRun, paseo: PaseoApi, command?: FactoryCommandReceipt) {
    if (previous.status === "waiting_gate" && previous.pendingGate?.kind !== "manual_intervention") {
      return this.commit(next, paseo);
    }
    this.stoppingWorkspaces.set(previous.workspaceId, stageWorker(previous));
    try {
      const intent = next.status === "canceled" ? "cancel" : "pause";
      const stopping = await this.commit(stopState({ ...previous, pendingHandoff: next.pendingHandoff }, intent, now()), paseo);
      try {
        await this.stopWorker(previous, paseo);
      } catch (error) {
        await this.commit(stopState(stopping, intent, now(), true));
        throw error;
      }
      const confirmed = structuredClone(next);
      delete confirmed.stopIntent;
      confirmed.revision = stopping.revision + 1;
      confirmed.updatedAt = now();
      revokeTerm(confirmed, previous.currentRole);
      delete confirmed.detached;
      if (confirmed.status === "paused") {
        confirmed.stoppedAttempt = true;
        const role = confirmed.roleAgents[confirmed.currentRole];
        if (role) role.status = "idle";
      }
      const tail = confirmed.history.splice(previous.history.length);
      confirmed.history = [...stopping.history];
      for (const event of tail) {
        confirmed.history.push({ ...event, id: confirmed.id + ":" + confirmed.history.length, at: confirmed.updatedAt });
      }
      if (!tail.length) confirmed.history.push({
        id: confirmed.id + ":" + confirmed.history.length, at: confirmed.updatedAt, event: "pause",
        stageId: confirmed.currentStageId, role: confirmed.currentRole, detail: "已确认停止", agentId: null,
      });
      if (command) confirmed.history.at(-1)!.command = command;
      return this.commit(restoreStoppedSpecialist(confirmed), paseo);
    } finally {
      this.stoppingWorkspaces.delete(previous.workspaceId);
      this.broadcast();
    }
  }

  private dispatchPending(entry: FactoryUnfinishedWorker) {
    return this.launching.has(entry.runId) ||
      [...this.dispatchWorkers].some(worker => worker.runId === entry.runId && worker.agentId === entry.agentId);
  }

  private async stopWorker(run: FactoryRun, paseo: PaseoApi) {
    const entry = stageWorker(run);
    if (!entry) {
      if (run.activeAgentId || this.launching.has(run.id)) throw new Error("旧岗位身份不完整，停止未确认");
      const workers = await this.scanWorkers(paseo, { runId: run.id });
      if (workers.some(worker => worker.workspaceId === run.workspaceId)) {
        this.broadcast();
        throw new Error("工作区仍有旧岗位，无法确认原岗位身份，请核对会话");
      }
      return;
    }
    const { agentId } = entry;
    try {
      const stage = run.stages.find(item => item.id === run.currentStageId);
      const role = run.roleAgents[run.currentRole];
      if ((run.activeAgentId && run.activeAgentId !== agentId) ||
          (role && (role.agentId !== agentId || role.termId !== stage?.termId))) throw new Error("岗位任期不匹配");
      const launched = await this.launching.get(run.id)?.catch(() => null);
      const agent = launched ?? paseo.agents.ref(agentId);
      if (agent.id !== agentId) throw new Error("岗位标识不匹配");
      const snapshot = await agent.refresh();
      if (snapshot === null) {
        if (launched || this.dispatchPending(entry)) throw new Error("原岗位仍在派发中");
        const workers = await this.scanWorkers(paseo, { runId: run.id, missingAgentId: agentId });
        if (workers.some(worker => worker.workspaceId === run.workspaceId)) throw new Error("工作区仍有旧岗位");
      } else {
        const worker = verifyWorker(run, agentId, snapshot.agent);
        if (await occupied(agent, worker)) {
          await agent.reload();
          const stopped = verifyWorker(run, agentId, (await agent.refresh())?.agent);
          if (await occupied(agent, stopped)) throw new Error("岗位仍在执行或存在排队任务");
        }
        const others = await this.scanWorkers(paseo, { runId: run.id });
        if (others.some(item => item.runId === run.id && item.agentId !== agentId)) {
          throw new Error("同一任务还有其他岗位未停止");
        }
      }
      this.unconfirmed.delete(agentId);
      this.directoryWorkers = this.directoryWorkers.filter(item => item.agentId !== agentId);
    } catch (error) {
      this.unconfirmed.set(agentId, entry);
      throw new Error("原岗位中断未确认，请核对岗位会话：" + (error instanceof Error ? error.message : String(error)));
    } finally {
      this.broadcast();
    }
  }

  supplement(runId: string, detail: string, expectedRevision?: number, command?: FactoryCommandReceipt) {
    return this.enqueue(runId, async () => {
      const run = structuredClone(this.requireRun(runId));
      if (command && alreadyApplied(run, command)) return run;
      if (expectedRevision !== undefined && expectedRevision !== run.revision) throw new Error("任务版本已更新，请重新确认补充内容");
      if (run.stopIntent) throw new Error("停止未确认，请先重新检查");
      if (run.completedAt) throw new Error("流水线已结束，请新建会话");
      run.revision++;
      run.updatedAt = now();
      if (run.pendingGate) run.pendingGate.id = run.id + ":gate:" + run.history.length;
      run.history.push({
        id: run.id + ":" + run.history.length, at: run.updatedAt, stageId: run.currentStageId,
        role: run.currentRole, event: "supplement", detail, explicitNote: true, agentId: run.activeAgentId, ...(command && { command }),
      });
      return this.commit(run);
    });
  }

  private testPolicy(run: FactoryRun): LocalChecks["testPolicy"] {
    const projectId = run.projectId;
    if (!projectId || run.currentStageId !== "test" || run.currentRole !== "tester" || !run.reviewStageActions ||
        !run.roleAgents.tester?.termId || !canReviewChecks(run)) return;
    const promptHash = run.stages.find(stage => stage.id === "test")?.testPromptHash;
    return { projectId, promptHash, revision: () => this.settingsVersion, read: async () => {
      const version = this.settingsVersion;
      const settings = await this.options.settings();
      if (version !== this.settingsVersion || this.staff.warning || this.runs.get(run.id)?.projectId !== projectId) {
        throw new Error("测试授权上下文已变化");
      }
      const modes = settings.projectTestModes;
      return modes && Object.hasOwn(modes, projectId) ? modes[projectId] : "shadow";
    } };
  }

  private reviewReporter(bound: FactoryRun, agentId: string): NonNullable<LocalChecks["reportReview"]> {
    return (requestId, review, reason, test) => {
      const key = permissionKey(bound, agentId, requestId);
      void this.enqueue(bound.id, async () => {
        const run = this.runs.get(bound.id);
        if (!run || !ownsTurn(run, bound, agentId)) return;
        const prior = run.permissionEvents?.find(e => e.key === key) ?? observePermission(bound, key, now());
        if (prior.review === "allow" || prior.review === "deny" ||
            (prior.review === review && prior.reason === reason && isDeepStrictEqual(prior.test, test))) return;
        await this.commit(recordPermission(run, { ...prior, review, reason, ...(test && { test }) }));
      }).catch(() => console.warn("[factory] permission review record unavailable"));
    };
  }

  permissionShown(id: string, key: string, surface: "panel" | "timeline") {
    return this.enqueue(id, async () => {
      const run = this.runs.get(id);
      const event = run?.permissionEvents?.find(item => item.key === key);
      if (!run || !event?.manualAt || run.pendingPermission?.eventKey !== key) return false;
      const field = surface === "panel" ? "panelAt" : "timelineAt";
      if (!event[field]) await this.commit(recordPermission(run, { ...event, [field]: now() }));
      return true;
    });
  }

  private async notifyPermission(run: FactoryRun, key: string) {
    const attempt = run.permissionEvents?.find(e => e.key === key)?.notificationAttempts;
    if (this.closed || !attempt || run.pendingPermission?.eventKey !== key) return;
    const result: { status: string } = await this.options.notifications.send({
      title: factoryDisplayName(run) + "等待权限：" + FACTORY_ROLE_LABELS[run.currentRole],
      body: "请在工厂看板核对本次请求",
      key: "factory:perm:" + key,
      open: { type: "workspace", workspaceId: run.workspaceId },
      data: { runId: run.id, eventKey: key },
    }).catch(() => ({ status: "failed" as const }));
    const notification = result.status === "sent" || result.status === "suppressed" || result.status === "deduplicated"
      ? result.status : "failed";
    await this.enqueue(run.id, async () => {
      const latest = this.runs.get(run.id);
      const event = latest?.permissionEvents?.find(e => e.key === key);
      if (!this.closed && latest && event?.notification === "claimed" && event.notificationAttempts === attempt) {
        await this.commit(recordPermission(latest, { ...event, notification }));
      }
    });
    if (notification !== "failed" || this.closed || attempt >= 3) return;
    await new Promise(resolve => setTimeout(resolve, attempt * 250));
    const retry = await this.enqueue(run.id, async () => {
      const latest = this.runs.get(run.id);
      const event = latest?.permissionEvents?.find(e => e.key === key);
      if (this.closed || latest?.status !== "running" || latest.pendingPermission?.eventKey !== key ||
          event?.notification !== "failed" || event.notificationAttempts !== attempt || !shouldNotify(event, true)) return;
      return this.commit(recordPermission(latest, { ...event, notification: "claimed", notificationAttempts: attempt + 1 }));
    });
    if (retry) await this.notifyPermission(retry, key);
  }

  private async awaitTurnWithPermissions(
    id: string,
    current: () => boolean,
    role: FactoryRole,
    agent: Agent,
    initial: Pick<WaitResult, "status" | "error">,
  ) {
    let result: Pick<WaitResult, "status" | "error"> = initial;
    while ((result.status === "permission" || result.status === "timeout") && current()) {
      const snap = await agent.refresh();
      if (!current()) return result;
      if (result.status === "timeout") {
        const refreshed = snap?.agent;
        if (!refreshed || refreshed.archivedAt || refreshed.status === "closed") {
          return { status: "error", error: "岗位会话已关闭或归档，本轮未产出回复" };
        }
        if (refreshed.lastError) {
          return { status: "error", error: refreshed.lastError };
        }
        if (refreshed.pendingPermissions?.length) {
          result = { status: "permission", error: null };
          continue;
        }
        if (busy(refreshed)) {
          result = await agent.waitForFinish();
          continue;
        }
        if (refreshed.status === "idle") {
          return { status: "idle", error: null };
        }
        return { status: "error", error: "岗位状态异常：" + refreshed.status };
      }
      const request = snap?.agent.pendingPermissions?.[0];
      if (!request) {
        result = await agent.waitForFinish();
        continue;
      }
      if (canReviewChecks(this.requireRun(id))) {
        let pendingDone = pendingReviewFor(agent.id, request.id);
        if (!pendingDone) {
          await new Promise(resolve => setTimeout(resolve, 60));
          if (!current()) return result;
          pendingDone = pendingReviewFor(agent.id, request.id);
        }
        if (pendingDone) await pendingDone;
        if (!current()) return result;
        const latest = await agent.refresh();
        if (!current()) return result;
        if (!latest?.agent.pendingPermissions?.some(item => item.id === request.id)) {
          result = await agent.waitForFinish();
          continue;
        }
      }
      const key = permissionKey(this.requireRun(id), agent.id, request.id);
      const settings = await this.options.settings().catch(() => this.settings);
      if (!current()) return result;
      const permission = { ...toAgentPermission(agent.id, role, request), eventKey: key };
      const notify = await this.enqueue(id, async () => {
        if (!current()) return false;
        const run = this.requireRun(id);
        const at = now();
        const event = observePermission(run, key, at);
        const notify = shouldNotify(event, settings.deduplicatePermissionNotifications);
        const next = setPendingPermission(run, permission, at, Boolean(event.manualAt));
        await this.commit(recordPermission(next, {
          ...event, manualAt: event.manualAt ?? at, notification: notify ? "claimed" : event.notification,
          notificationAttempts: (event.notificationAttempts ?? 0) + Number(notify),
        }));
        return notify;
      });
      if (!current()) return result;
      if (notify) void this.notifyPermission(this.requireRun(id), key)
        .catch(() => console.warn("[factory] permission notification unavailable"));
      await waitForPermissionCleared(agent, request.id, current, this.permissionWakers);
      if (!current()) return result;
      await this.enqueue(id, async () => {
        if (current() && this.requireRun(id).pendingPermission?.eventKey === key) {
          await this.commit(setPendingPermission(this.requireRun(id), null, now()));
        }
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
      if (!ownsTurn(run, run, input.agentId) ||
          permissionKey(run, input.agentId, input.permissionId) !== input.eventKey || pending?.role !== run.currentRole ||
          pending.eventKey !== input.eventKey ||
          pending.permissionId !== input.permissionId || pending.agentId !== input.agentId) {
        throw new Error("权限请求已失效或已处理");
      }
      await this.checkStorage();
      const agent = paseo.agents.ref(input.agentId);
      const worker = verifyWorker(run, input.agentId, (await agent.refresh())?.agent);
      if (!worker.pendingPermissions.some(item => item.id === input.permissionId)) throw new Error("权限请求已失效或已处理");
      await agent.respondToPermission({
        requestId: input.permissionId,
        response: input.behavior === "allow"
          ? { behavior: "allow" }
          : { behavior: "deny", message: "用户在软件工厂看板拒绝了权限请求" },
      });
      const at = now();
      const next = setPendingPermission(run, null, at);
      const event = run.permissionEvents?.find(e => e.key === pending.eventKey);
      return this.commit(event ? recordPermission(next, { ...event, response: input.behavior, respondedAt: at }) : next);
    });
  }

  private async dispatchStage(id: string, token: number, paseo: PaseoApi, resume: boolean) {
    if (!this.current(id, token)) return;
    const run = this.requireRun(id);
    const stage = run.currentStageId;
    const role = getStageOwnerRole(run, stage);
    let binding: FactoryRun | undefined = resume ? run : undefined;
    const current = () => this.current(id, token) && (!binding ||
      (!!binding.activeAgentId && ownsTurn(this.runs.get(id), binding, binding.activeAgentId)));
    let worker: FactoryUnfinishedWorker | undefined;
    let activeAgentId: string | undefined;
    let unregister: (() => void) | undefined;
    let skipArchiveRecovery = false;
    try {
      const record = run.stages.find(item => item.id === stage)!;
      let clientMessageId: string;
      let agent: Agent;
      let initialResult: Pick<WaitResult, "status" | "error">;
      if (resume) {
        if (!record.agentId || !record.clientMessageId) throw new Error("缺少原岗位轮次，请显式重试");
        activeAgentId = record.agentId;
        clientMessageId = record.clientMessageId;
        agent = paseo.agents.ref(record.agentId);
        const original = verifyResumeWorker(run, record.agentId, (await agent.refresh())?.agent);
        if (!current()) return;
        this.unconfirmed.delete(agent.id);
        worker = { workspaceId: run.workspaceId, runId: id, agentId: record.agentId };
        this.dispatchWorkers.add(worker);
        initialResult = original.pendingPermissions?.length ? { status: "permission", error: null }
          : busy(original) ? await agent.waitForFinish() : { status: "idle", error: null };
      } else {
        const { profiles, bindings } = await this.refresh(paseo);
        if (!current()) return;
        if (stage === "test" && this.settings.previewEnabled && this.settings.previewAutoSync) {
          await this.autoSyncPreviewBeforeTest(id, current);
          if (!current()) return;
        }
        if (stage === "intake") {
          const binding = await this.lookupRequestedIssue(run);
          if (!current()) return;
          if (binding) {
            await this.enqueue(id, async () => {
              if (current()) await this.commit(bindRunIssue(this.requireRun(id), binding, now()));
            });
            if (!current()) return;
          }
        }
        const projectId = run.projectId ?? (await paseo.workspaces.ref(run.workspaceId).refresh())?.projectId;
        const selected = await this.enqueue("appointments", async () => {
          if (!current()) return;
          return this.staff.select({ ...run, projectId }, role, profiles.map(profileInfo), bindings[role]);
        });
        if (!selected || !current()) return;
        const { appointmentId, bot } = selected;
        const profile = profiles.find(p => p.id === bot.profileId)!;
        const previous = run.roleAgents[role];
        const existing = previous && paseo.agents.ref(previous.agentId);
        const snapshot = await existing?.refresh();
        if (!current()) return;
        const available = existing && snapshot && !snapshot.agent.archivedAt;
        const reuse = available && (!snapshot.agent.model || snapshot.agent.model === profile.model) &&
          (!snapshot.agent.provider || snapshot.agent.provider === profile.provider) &&
          previous.appointmentId === appointmentId && previous.botId === bot.id &&
          previous.profileId === profile.id && previous.provider === profile.provider && previous.model === profile.model;
        if (available && await occupied(existing, verifyWorker(run, existing.id, snapshot.agent))) {
          throw new Error("原岗位仍在执行，请核对会话");
        }
        clientMessageId = randomUUID();
        const agentId = reuse ? existing.id : randomUUID();
        const info = reuse ? previous : {
          agentId, appointmentId, botId: bot.id, profileId: profile.id, profileName: profile.name,
          provider: profile.provider, model: profile.model ?? "", status: "running",
        };
        await this.enqueue(id, async () => {
          if (!current()) return;
          const bound = bindStageAgent(this.requireRun(id), stage, info, now(), clientMessageId);
          if (projectId) bound.projectId = projectId;
          if (stage === "review") await bindReviewRepository(bound, this.options.execCommand);
          if (stage === "test" && this.testPolicy(bound)) {
            const prompt = stagePrompt(bound, clientMessageId, profile.modeId);
            bound.stages.find(item => item.id === stage)!.testPromptHash = createHash("sha256").update(prompt).digest("hex");
          }
          await this.commit(bound);
        });
        if (!current()) return;
        binding = this.requireRun(id);
        if (!current()) return;
        const target = await this.confirmedTarget(binding);
        const approvedMerge = target?.platform === "github" ? target : undefined;
        if (!current()) return;
        const boundRun = this.requireRun(id);
        if (stage === "closing" && !target) throw new Error("收尾目标已失效，请人工核对后重新确认");
        const prompt = stagePrompt(boundRun, clientMessageId, profile.modeId, target);
        if (canReviewChecks(boundRun)) {
          const supplements = boundRun.history.filter(entry => entry.event === "supplement").length;
          unregister = registerLocalChecks(agentId, {
            testPolicy: this.testPolicy(boundRun), reportReview: this.reviewReporter(boundRun, agentId),
            workspaceId: run.workspaceId, cwd: run.cwd, messageId: clientMessageId, prompt,
            requirement: reviewRequirement(boundRun)!, approvedMerge,
            ...(boundRun.reviewStageActions && { runId: id, stageId: stage, role, cleanupWorktreeOnClose: run.cleanupWorktreeOnClose }),
            current: () => {
              const latest = this.runs.get(id);
              return current() && latest?.activeAgentId === agentId &&
                latest.history.filter(entry => entry.event === "supplement").length === supplements &&
                (!target || (isDeepStrictEqual(target, reviewTarget(latest)) &&
                  isDeepStrictEqual(target, latest.stages.find(s => s.id === "close_gate" && s.status === "passed")?.confirmedMerge)));
            },
          });
        }
        worker = { workspaceId: run.workspaceId, runId: id, agentId };
        activeAgentId = agentId;
        this.dispatchWorkers.add(worker);
        const launch = reuse
          ? existing.send(prompt, { activeTurnBehavior: "queue", messageId: clientMessageId }).then(() => existing)
          : paseo.workspaces.ref(run.workspaceId).agents.create({
              agentId, background: true,
              config: buildAgentConfigFromProfile(profile),
              title: ("工厂｜" + FACTORY_ROLE_LABELS[role] + "·" + run.title).slice(0, 60),
              labels: { [FACTORY_RUN_LABEL]: id, "paseo-plus.factory-role": role,
                "paseo-plus.factory-bot": bot.id, "paseo-plus.factory-appointment": appointmentId },
              prompt, clientMessageId,
            });
        this.launching.set(id, launch);
        try {
          agent = await launch;
        } finally {
          this.launching.delete(id);
        }
        if (!current()) return;
        if (agent.id !== agentId) throw new Error("岗位返回身份与预分配标识不匹配");
        if (!reuse) {
          const actual = (await agent.refresh())?.agent;
          if (!current()) return;
          if (actual && ((actual.model && actual.model !== bot.model) || (actual.provider && actual.provider !== bot.provider))) {
            await this.enqueue(id, async () => {
              if (!current()) return;
              const latest = this.requireRun(id);
              await this.commitAndStop(latest, applyControlAction(latest, {
                action: "pause", runId: id, note: "宿主实际模型与任命不符，请核对岗位预设",
              }, now()), paseo);
            });
            return;
          }
        }
        initialResult = await agent.waitForFinish();
      }
      if (!current()) return;
      const result = await this.awaitTurnWithPermissions(id, current, role, agent, initialResult);
      if (!current()) return;
      if (result.status !== "idle" || result.error) {
        throw new Error(result.error || "岗位未完成：" + result.status);
      }
      if (worker) this.dispatchWorkers.delete(worker);
      this.directoryWorkers = this.directoryWorkers.filter(item => item.agentId !== agent.id);
      worker = undefined;
      const verdict = await readVerdict(agent, clientMessageId, current, this.options.wait, paseo.workspaces.ref(run.workspaceId));
      if (!current()) return;
      if (stage === "closing" && verdict.decision !== "proceed") {
        skipArchiveRecovery = true;
      }
      if (resume || run.specialist) {
        const original = verifyResumeWorker(run, agent.id, (await agent.refresh())?.agent);
        if (original.status !== "idle" || await occupied(agent, original)) {
          throw new Error("原岗位仍有未完成任务，请核对会话");
        }
      }
      let closingForCleanup: FactoryRun | null = null;
      let fallbackArchiveRoot: string | undefined;
      await this.enqueue(id, async () => {
        if (!current()) return;
        const run = this.requireRun(id);
        const issue = stage === "intake" && verdict.decision === "proceed"
          ? await this.prepareIssueAfterIntake(
              { ...run, acceptanceCriteria: verdict.acceptanceCriteria ?? [] },
              { title: verdict.issueTitle, body: verdict.issueBody, summary: verdict.summary },
            )
          : undefined;
        if (!current()) return;
        let externallyArchived = false;
        if (stage === "closing" && verdict.decision === "proceed") {
          let archiveState = await this.inspectWorkspaceArchiveState(run.workspaceId, paseo);
          if (!current()) return;
          if (archiveState?.archived) {
            if (!await this.verifiedMergeResult(run, { fallbackCwd: archiveState.workspace?.projectRootPath })) {
              skipArchiveRecovery = true;
              throw new Error("无法确认已批准的 PR 已按已审提交合并，已保留工作区，请人工核对合并状态与目标");
            }
            if (!current()) return;
            externallyArchived = true;
            fallbackArchiveRoot = archiveState.workspace?.projectRootPath;
          } else {
            const verifiedLive = await this.verifiedMergeResult(run);
            if (!current()) return;
            if (!verifiedLive) {
              archiveState = await this.inspectWorkspaceArchiveState(run.workspaceId, paseo);
              if (!current()) return;
              if (!archiveState?.archived ||
                  !await this.verifiedMergeResult(run, { fallbackCwd: archiveState.workspace?.projectRootPath })) {
                skipArchiveRecovery = true;
                throw new Error("无法确认已批准的 PR 已按已审提交合并，已保留工作区，请人工核对合并状态与目标");
              }
              if (!current()) return;
              externallyArchived = true;
              fallbackArchiveRoot = archiveState.workspace?.projectRootPath;
            }
          }
        }
        const timestamp = now();
        let next = applyStageResult(this.requireRun(id), stage, verdict, timestamp, issue?.confirmation);
        if (issue?.binding) delete next.issueSubmissionPending;
        if (next.pendingGate?.kind === "close") {
          next.pendingGate.mergeTarget = await this.verifiedTarget(next);
          if (!current()) return;
        }
        if (issue?.binding) next = bindRunIssue(next, issue.binding, timestamp);
        if (stage === "deliver" && next.issueNumber !== null) {
          next = { ...next, prBody: ensureClosesClause(next.prBody, next.issueNumber) };
        }
        if (externallyArchived && next.status === "completed") {
          next = recordCompletionNote(
            next,
            "workspace_archive_skipped",
            "检测到 PR 合并后工作区已被 Paseo 自动归档，跳过重复清理",
            timestamp,
          );
        }
        skipArchiveRecovery = true;
        const committed = await this.commit(next, paseo);
        if (stage === "closing" && committed.status === "completed" && committed.cleanupWorktreeOnClose && !externallyArchived) {
          closingForCleanup = run;
        }
      });
      const postStage = this.runs.get(id);
      if (!this.closed && postStage && (postStage.status === "completed" || postStage.status === "canceled")) {
        this.bumpPreviewEpoch(id);
        await this.finalizePreviewAndRelease(id, fallbackArchiveRoot);
      }
      if (closingForCleanup && !this.closed) {
        await this.archiveCompletedWorkspace(closingForCleanup, paseo);
      }
    } catch (error) {
      if (!current()) return;
      if (stage === "closing" && !skipArchiveRecovery) {
        const recovered = await this.tryCompleteAutoArchivedClosing(id, token, paseo, () => {
          const trackedId = worker?.agentId ?? activeAgentId;
          if (worker) {
            this.dispatchWorkers.delete(worker);
            worker = undefined;
          }
          if (trackedId) {
            this.directoryWorkers = this.directoryWorkers.filter(item => item.agentId !== trackedId);
          }
        });
        if (recovered || !current()) return;
      }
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

  private async tryCompleteAutoArchivedClosing(
    id: string,
    token: number,
    paseo: PaseoApi,
    clearWorker: () => void,
  ): Promise<boolean> {
    const current = () => this.current(id, token);
    if (!current()) return false;
    const latest = this.runs.get(id);
    if (!latest || latest.currentStageId !== "closing" || latest.status !== "running") return false;
    const archiveState = await this.inspectWorkspaceArchiveState(latest.workspaceId, paseo);
    if (!current() || !archiveState?.archived) return false;
    const archived = { fallbackCwd: archiveState.workspace?.projectRootPath };
    let completed = false;
    await this.enqueue(id, async () => {
      if (!current()) return;
      const run = this.requireRun(id);
      if (run.currentStageId !== "closing" || run.status !== "running") return;
      if (!await this.verifiedMergeResult(run, archived)) return;
      if (!current()) return;
      clearWorker();
      const timestamp = now();
      const summary = "已通过远端核验确认获批 PR 按已审提交合并，工作区已被 Paseo 自动归档";
      let next = applyStageResult(run, "closing", { decision: "proceed", summary }, timestamp);
      next = recordCompletionNote(
        next,
        "workspace_archive_skipped",
        "检测到 PR 合并后工作区已被 Paseo 自动归档，跳过重复清理",
        timestamp,
      );
      await this.commit(next, paseo);
      completed = true;
    });
    if (completed && !this.closed) {
      this.bumpPreviewEpoch(id);
      await this.finalizePreviewAndRelease(id, archived.fallbackCwd);
    }
    return completed;
  }

  private async archiveCompletedWorkspace(closing: FactoryRun, paseo: PaseoApi) {
    await this.enqueue(closing.id, async () => {
      const latest = this.runs.get(closing.id);
      if (!latest || latest.status !== "completed" || !latest.cleanupWorktreeOnClose) return;
      const workspaceRef = paseo.workspaces.ref(latest.workspaceId);
      let event: "workspace_archived" | "workspace_archive_skipped" | "workspace_archive_failed" = "workspace_archived";
      let detail = "已自动归档工作区并清理 Worktree";
      try {
        const workspace = await workspaceRef.refresh();
        if (!workspace || workspace.archivingAt) {
          event = "workspace_archive_skipped";
          detail = "工作区已归档或正在归档，跳过重复清理";
        } else if (workspace.workspaceKind !== "worktree") {
          event = "workspace_archive_skipped";
          detail = `当前工作区非 Worktree（${workspace.workspaceKind ?? "unknown"}），已保留工作区`;
        } else if (typeof workspaceRef.archive !== "function") {
          event = "workspace_archive_skipped";
          detail = "当前 Paseo 宿主不支持自动归档工作区，请手动清理 Worktree";
        } else {
          const matchesWorkspace = workspace.id === latest.workspaceId &&
            (workspace.workspaceDirectory ?? workspace.projectRootPath) === latest.cwd;
          const verified = matchesWorkspace && await this.verifiedMergeResult(closing);
          if (this.closed || this.runs.get(latest.id) !== latest) return;
          if (!verified) {
            const archiveState = matchesWorkspace
              ? await this.inspectWorkspaceArchiveState(latest.workspaceId, paseo)
              : null;
            if (this.closed || this.runs.get(latest.id) !== latest) return;
            if (archiveState?.archived &&
                await this.verifiedMergeResult(closing, { fallbackCwd: archiveState.workspace?.projectRootPath })) {
              if (this.closed || this.runs.get(latest.id) !== latest) return;
              event = "workspace_archive_skipped";
              detail = "检测到 PR 合并后工作区已被 Paseo 自动归档，跳过重复清理";
            } else {
              if (this.closed || this.runs.get(latest.id) !== latest) return;
              const paused = applyStageFailure({ ...closing, revision: latest.revision }, "closing",
                "归档前无法再次核实工作区及已审提交的合并状态，已保留工作区，请人工核对", now());
              await this.commit(paused, paseo);
              return;
            }
          } else if (this.trackedWorkers().some(worker => worker.workspaceId === latest.workspaceId)) {
            event = "workspace_archive_skipped";
            detail = "检测到工作区存在尚未确认结束的工厂岗位会话，已保留工作区避免中断";
          } else if (await hasBusyForeignAgent(paseo, latest)) {
            event = "workspace_archive_skipped";
            detail = "检测到工作区存在其他运行中的非工厂会话，已保留工作区避免中断";
          } else {
            if (this.closed || this.runs.get(latest.id) !== latest) return;
            const result = await workspaceRef.archive();
            if (result?.error) {
              event = "workspace_archive_failed";
              detail = "PR 已合并完成，但自动归档工作区失败，请手动清理：" + result.error;
            }
          }
        }
      } catch (error) {
        event = "workspace_archive_failed";
        detail = "PR 已合并完成，但自动归档工作区失败，请手动清理：" +
          (error instanceof Error ? error.message : String(error));
      }
      const current = this.runs.get(latest.id);
      if (!current) return;
      const recorded = recordCompletionNote(current, event, detail, now());
      await this.commit(recorded).catch(error => {
        if (this.runs.has(latest.id)) console.warn("[factory] archive history", error);
      });
    }).catch(error => console.warn("[factory] archive workspace", error));
  }

  private preserveCleanVm(
    previous: FactoryRun["previewEnv"],
    next: NonNullable<FactoryRun["previewEnv"]>,
  ): NonNullable<FactoryRun["previewEnv"]> {
    if (next.status === "released" || !previous?.cleanVmId || next.cleanVmId) return next;
    return {
      ...next,
      cleanVmId: previous.cleanVmId,
      cleanVncUrl: previous.cleanVncUrl,
    };
  }

  private async releaseSupersededSync(
    runId: string,
    settings: FactorySettings,
    synced: NonNullable<FactoryRun["previewEnv"]>,
    fallbackRun: FactoryRun,
  ): Promise<FactoryRun | null> {
    const latest = this.runs.get(runId) ?? fallbackRun;
    const candidate = this.preserveCleanVm(latest.previewEnv, synced);
    const released = await this.previewClient.releaseLease(settings, { ...latest, previewEnv: candidate });
    if (!released) return this.runs.get(runId) ?? null;
    const currentRun = this.runs.get(runId);
    if (!currentRun || this.closed) return null;
    return this.commit(applyPreviewEnv(currentRun, released, now(), {
      event: released.status === "released" ? "preview_released" : "preview_failed",
      detail: released.status === "released"
        ? "已回收被取消的预览同步资源"
        : (released.lastError ?? "回收被取消的预览同步资源失败"),
    }));
  }

  private async autoSyncPreviewBeforeTest(id: string, current: () => boolean) {
    let epoch = 0;
    await this.enqueuePreview(id, async () => {
      try {
        const initial = this.runs.get(id);
        if (!initial || !current()) return;
        const plan = await this.previewClient.resolvePlan(initial, this.settings.previewRuntimeMode);
        if (!plan.hasPreviewServer || !current()) return;
        const runSnapshot = await this.enqueue<FactoryRun | null>(id, async () => {
          if (!current()) return null;
          const latest = this.requireRun(id);
          if (latest.status === "completed" || latest.status === "canceled") return null;
          epoch = this.bumpPreviewEpoch(id);
          return this.commit(applyPreviewEnv(latest, {
            target: plan.target,
            kind: plan.target === "mac-local" ? "local-app" : "url",
            status: "syncing",
            leaseId: latest.previewEnv?.leaseId ?? latest.id,
            previewUrl: latest.previewEnv?.previewUrl ?? null,
            localLaunchTarget: latest.previewEnv?.localLaunchTarget ?? null,
            cleanVmId: latest.previewEnv?.cleanVmId ?? null,
            cleanVncUrl: latest.previewEnv?.cleanVncUrl ?? null,
            hotReload: plan.config.preview?.mode !== "compose",
            remoteHost: latest.previewEnv?.remoteHost ?? null,
            remoteBaseDir: latest.previewEnv?.remoteBaseDir ?? null,
            composeFile: latest.previewEnv?.composeFile ?? null,
            durationMs: null,
            syncedAt: latest.previewEnv?.syncedAt ?? null,
            expiresAt: latest.previewEnv?.expiresAt ?? null,
            lastError: null,
          }, now()));
        });
        if (!runSnapshot || !epoch) return;
        const synced = await this.previewClient.syncPreview(this.settings, runSnapshot, plan);
        const epochChanged = this.previewEpochs.get(id) !== epoch;
        if (this.closed || epochChanged || !current()) {
          await this.enqueue(id, async () => {
            await this.releaseSupersededSync(id, this.settings, synced, runSnapshot);
          }).catch(() => undefined);
          return;
        }
        await this.enqueue(id, async () => {
          const latest = this.runs.get(id);
          if (!latest || this.closed || this.previewEpochs.get(id) !== epoch || !current() ||
              latest.status === "completed" || latest.status === "canceled" || latest.previewEnv?.status === "released") {
            await this.releaseSupersededSync(id, this.settings, synced, latest ?? runSnapshot).catch(() => undefined);
            return;
          }
          const merged = this.preserveCleanVm(latest.previewEnv, synced);
          const detail = merged.previewUrl
            ? `开发预览已就绪：${merged.previewUrl}`
            : merged.localLaunchTarget
              ? `本机构建已就绪：${merged.localLaunchTarget}`
              : "开发预览已同步";
          await this.commit(applyPreviewEnv(latest, merged, now(), {
            event: "preview_synced",
            detail,
          }));
        });
      } catch (error) {
        if (!current() || (epoch && this.previewEpochs.get(id) !== epoch)) {
          if (error instanceof RemoteLeaseError) {
            await this.enqueue(id, async () => {
              const latest = this.runs.get(id);
              if (!latest || this.closed) return;
              await this.commit(applyPreviewEnv(latest, this.preserveCleanVm(latest.previewEnv, error.lease), now(), {
                event: "preview_failed",
                detail: "自动同步预览失败：" + error.message.slice(0, 200),
              }));
            }).catch(() => undefined);
          }
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        const failedEnv = error instanceof RemoteLeaseError ? error.lease : null;
        await this.enqueue(id, async () => {
          const latest = this.runs.get(id);
          if (!latest || !current() || (epoch && this.previewEpochs.get(id) !== epoch) ||
              latest.status === "completed" || latest.status === "canceled" || latest.previewEnv?.status === "released") {
            return;
          }
          const nextFailed = failedEnv
            ? this.preserveCleanVm(latest.previewEnv, failedEnv)
            : {
                target: latest.previewEnv?.target ?? (latest.envTarget === "auto" ? this.settings.previewRuntimeMode : latest.envTarget),
                kind: latest.previewEnv?.kind ?? "url",
                status: "failed" as const,
                leaseId: latest.previewEnv?.leaseId ?? latest.id,
                previewUrl: latest.previewEnv?.previewUrl ?? null,
                localLaunchTarget: latest.previewEnv?.localLaunchTarget ?? null,
                cleanVmId: latest.previewEnv?.cleanVmId ?? null,
                cleanVncUrl: latest.previewEnv?.cleanVncUrl ?? null,
                hotReload: latest.previewEnv?.hotReload ?? false,
                remoteHost: latest.previewEnv?.remoteHost ?? null,
                remoteBaseDir: latest.previewEnv?.remoteBaseDir ?? null,
                composeFile: latest.previewEnv?.composeFile ?? null,
                durationMs: null,
                syncedAt: latest.previewEnv?.syncedAt ?? null,
                expiresAt: latest.previewEnv?.expiresAt ?? null,
                lastError: message.slice(0, 300),
              };
          await this.commit(applyPreviewEnv(latest, nextFailed, now(), { event: "preview_failed", detail: "自动同步预览失败：" + message.slice(0, 200) }));
        }).catch(() => undefined);
      }
    });
  }

  private async finalizePreviewAndRelease(runId: string, fallbackCwd?: string) {
    try {
      const current = this.runs.get(runId);
      if (!current || this.closed) return;
      const settings = await this.options.settings().catch(() => this.settings);
      this.settings = settings;
      const verifiedMerge = reviewTarget(current);
      const closedViaMerge = Boolean(
        current.status === "completed" &&
        verifiedMerge &&
        current.stages.find(item => item.id === "close_gate")?.status === "passed" &&
        current.stages.find(item => item.id === "closing")?.status === "passed",
      );
      if (closedViaMerge && verifiedMerge && settings.releaseAutoPromote) {
        const merged = await this.resolveMergedMainCommit(current, verifiedMerge, fallbackCwd);
        if ("error" in merged) {
          const fallbackPlan = (await directoryExists(current.cwd))
            ? await this.previewClient.resolvePlan(current, settings.previewRuntimeMode).catch(() => null)
            : (fallbackCwd && await directoryExists(fallbackCwd))
              ? await this.previewClient.resolvePlan({ ...current, cwd: fallbackCwd }, settings.previewRuntimeMode).catch(() => null)
              : null;
          if (settings.releaseDockerHost.trim() || fallbackPlan?.config.release) {
            await this.enqueue(runId, async () => {
              const latest = this.runs.get(runId);
              if (!latest || this.closed) return;
              await this.commit(applyReleaseStatus(latest, {
                kind: fallbackPlan?.config.release?.kind ?? "demo-url",
                url: fallbackPlan?.config.release?.url ?? null,
                status: "failed",
                deployedSha: null,
                targetSha: null,
                versionLabel: null,
                pendingReleaseId: null,
                releaseHost: null,
                releaseBaseDir: null,
                releaseProjectSlug: null,
                healthUrl: fallbackPlan?.config.release?.healthUrl?.trim() || null,
                shaField: fallbackPlan?.config.release?.healthUrl?.trim() ? fallbackPlan.config.release.shaField : null,
                durationMs: null,
                checkedAt: now(),
                lastError: merged.error,
              }, now(), { event: "demo_deploy_failed", detail: "主干演示自动发布中止：" + merged.error }));
            }).catch(() => undefined);
          }
        } else {
          const releaseRun = { ...current, cwd: merged.sourceCwd };
          const plan = typeof this.previewClient.resolveCommitPlan === "function"
            ? await this.previewClient.resolveCommitPlan(merged.sourceCwd, merged.mergeSha, settings.previewRuntimeMode).catch(() => null)
            : await this.previewClient.resolvePlan(releaseRun, settings.previewRuntimeMode).catch(() => null);
          const shouldPromote = Boolean(plan?.config.release) ||
            (Boolean(settings.releaseDockerHost.trim()) && Boolean(plan?.hasComposeFile));
          if (plan && shouldPromote) {
            const release = await this.previewClient.promoteRelease(settings, releaseRun, merged.mergeSha, plan)
              .catch(error => ({
                kind: plan.config.release?.kind ?? "demo-url" as const,
                url: plan.config.release?.url ?? null,
                status: "failed" as const,
                deployedSha: null,
                targetSha: merged.mergeSha,
                versionLabel: null,
                pendingReleaseId: null,
                releaseHost: null,
                releaseBaseDir: null,
                releaseProjectSlug: null,
                healthUrl: plan.config.release?.healthUrl?.trim() || null,
                shaField: plan.config.release?.healthUrl?.trim() ? plan.config.release.shaField : null,
                durationMs: null,
                checkedAt: now(),
                lastError: error instanceof Error ? error.message : String(error),
              }));
            await this.enqueue(runId, async () => {
              const latest = this.runs.get(runId);
              if (!latest || this.closed) return;
              const event = release.status === "failed" ? "demo_deploy_failed" : "demo_deployed";
              const detail = release.status === "failed"
                ? "主干演示状态核验失败：" + (release.lastError ?? "未知错误")
                : release.url
                  ? `主干演示已更新：${release.url}`
                  : "主干演示状态已更新";
              await this.commit(applyReleaseStatus(latest, release, now(), { event, detail }));
            }).catch(() => undefined);
          }
        }
      }
      await this.enqueuePreview(runId, async () => {
        const latestBeforeRelease = this.runs.get(runId);
        if (!latestBeforeRelease?.previewEnv || latestBeforeRelease.previewEnv.status === "released") return;
        this.bumpPreviewEpoch(runId);
        const released = await this.previewClient.releaseLease(settings, latestBeforeRelease);
        if (released) {
          await this.enqueue(runId, async () => {
            const latest = this.runs.get(runId);
            if (!latest || this.closed) return;
            await this.commit(applyPreviewEnv(latest, released, now(), {
              event: released.status === "released" ? "preview_released" : "preview_failed",
              detail: released.status === "released"
                ? "已自动释放临时预览环境"
                : (released.lastError ?? "自动释放临时预览环境失败"),
            }));
          }).catch(() => undefined);
        }
      });
    } catch (error) {
      console.warn("[factory] preview finalize", error);
    }
  }

  async previewAction(input: FactoryPreviewActionInput, paseo?: PaseoApi): Promise<FactoryRun> {
    await this.ready;
    if (input.action === "release") {
      this.bumpPreviewEpoch(input.runId);
    }
    return this.enqueuePreview(input.runId, async () => {
      const settings = await this.options.settings().catch(() => this.settings);
      this.settings = settings;
      return this.enqueue(input.runId, async () => {
        const run = this.requireRun(input.runId);
        if (input.action === "open_local") {
          await this.previewClient.openLocalPreview(run);
          return run;
        }
        if (input.action === "extend") {
          const extended = await this.previewClient.extendLease(settings, run);
          return this.commit(applyPreviewEnv(run, extended, now()));
        }
        if (input.action === "release") {
          this.bumpPreviewEpoch(run.id);
          if (run.previewEnv?.status === "released") return run;
          const released = await this.previewClient.releaseLease(settings, run);
          return this.commit(applyPreviewEnv(run, released, now(), {
            event: released?.status === "released" ? "preview_released" : "preview_failed",
            detail: released?.status === "released"
              ? "已手动释放临时预览环境"
              : (released?.lastError ?? "释放临时预览环境失败"),
          }));
        }
        if (input.action === "promote_demo" || input.action === "refresh_release") {
          const verifiedMerge = reviewTarget(run);
          const closedViaMerge = Boolean(
            run.status === "completed" &&
            verifiedMerge &&
            run.stages.find(item => item.id === "close_gate")?.status === "passed" &&
            run.stages.find(item => item.id === "closing")?.status === "passed",
          );
          const archiveRoot = paseo
            ? (await this.inspectWorkspaceArchiveState(run.workspaceId, paseo))?.workspace?.projectRootPath
            : undefined;
          let targetSha = run.releaseStatus?.targetSha ?? null;
          let releaseRun = (await directoryExists(run.cwd))
            ? run
            : archiveRoot && await directoryExists(archiveRoot)
              ? { ...run, cwd: archiveRoot }
              : run;
          if (input.action === "promote_demo" && closedViaMerge && verifiedMerge) {
            const merged = await this.resolveMergedMainCommit(run, verifiedMerge, archiveRoot, true);
            if ("error" in merged) throw new Error(merged.error);
            targetSha = merged.mergeSha;
            releaseRun = { ...run, cwd: merged.sourceCwd };
          } else if (input.action === "refresh_release" && !targetSha && closedViaMerge && verifiedMerge) {
            const merged = await this.resolveMergedMainCommit(run, verifiedMerge, archiveRoot, false);
            if ("error" in merged) {
              return this.commit(applyReleaseStatus(run, {
                kind: run.releaseStatus?.kind ?? "demo-url",
                url: run.releaseStatus?.url ?? null,
                status: "failed",
                deployedSha: null,
                targetSha: null,
                versionLabel: null,
                pendingReleaseId: null,
                releaseHost: null,
                releaseBaseDir: null,
                releaseProjectSlug: null,
                healthUrl: run.releaseStatus?.healthUrl ?? null,
                shaField: run.releaseStatus?.shaField ?? null,
                durationMs: null,
                checkedAt: now(),
                lastError: merged.error,
              }, now(), { event: "demo_deploy_failed", detail: "无法核实主干合并提交：" + merged.error }));
            }
            targetSha = merged.mergeSha;
            releaseRun = { ...run, cwd: merged.sourceCwd };
          }
          const releasePlan = targetSha && typeof this.previewClient.resolveCommitPlan === "function"
            ? await this.previewClient.resolveCommitPlan(releaseRun.cwd, targetSha, settings.previewRuntimeMode)
              .catch(() => this.previewClient.resolvePlan(releaseRun, settings.previewRuntimeMode))
            : await this.previewClient.resolvePlan(releaseRun, settings.previewRuntimeMode);
          const releaseStatus = input.action === "promote_demo"
            ? await this.previewClient.promoteRelease(settings, releaseRun, targetSha, releasePlan)
            : await this.previewClient.checkReleaseStatus(releaseRun, targetSha, releasePlan, settings.previewRuntimeMode);
          const event = releaseStatus.status === "failed" ? "demo_deploy_failed" : "demo_deployed";
          const detail = releaseStatus.status === "failed"
            ? "主干演示更新失败：" + (releaseStatus.lastError ?? "未知错误")
            : releaseStatus.url
              ? `主干演示状态已刷新：${releaseStatus.url}`
              : "主干演示状态已刷新";
          return this.commit(applyReleaseStatus(run, releaseStatus, now(), { event, detail }));
        }
        const plan = await this.previewClient.resolvePlan(run, settings.previewRuntimeMode);
        if (input.action === "sync") {
          const epoch = this.bumpPreviewEpoch(run.id);
          let synced: NonNullable<FactoryRun["previewEnv"]>;
          try {
            synced = await this.previewClient.syncPreview(settings, run, plan);
          } catch (error) {
            if (error instanceof RemoteLeaseError) {
              await this.commit(applyPreviewEnv(run, this.preserveCleanVm(run.previewEnv, error.lease), now(), {
                event: "preview_failed",
                detail: "同步预览失败：" + error.message.slice(0, 200),
              }));
            }
            throw error;
          }
          if (this.previewEpochs.get(run.id) !== epoch) {
            await this.releaseSupersededSync(run.id, settings, synced, run);
            return this.requireRun(run.id);
          }
          const merged = this.preserveCleanVm(run.previewEnv, synced);
          const detail = merged.previewUrl
            ? `开发预览已刷新：${merged.previewUrl}`
            : "本机构建预览已刷新";
          return this.commit(applyPreviewEnv(run, merged, now(), { event: "preview_synced", detail }));
        }
        if (input.action === "verify") {
          if (input.tier === "clean-vm") {
            const { previewEnv, testReport } = await this.previewClient.runLumeCleanVerify(settings, run, plan);
            const withEnv = applyPreviewEnv(run, previewEnv, now());
            return this.commit(applyTestReport(withEnv, testReport, now(), testReport.summary));
          }
          const report = await this.previewClient.runVerify(settings, run, input.tier ?? "fast", plan);
          const detail = `测试完成：通过 ${report.passed} · 失败 ${report.failed}${report.summary ? " · " + report.summary.slice(0, 120) : ""}`;
          return this.commit(applyTestReport(run, report, now(), detail));
        }
        const { previewEnv, testReport } = await this.previewClient.runLumeCleanVerify(settings, run, plan);
        const withEnv = applyPreviewEnv(run, previewEnv, now());
        return this.commit(applyTestReport(withEnv, testReport, now(), testReport.summary));
      });
    });
  }

  async runWorkerPreviewTool(
    agentId: string,
    action: "sync" | "verify" | "status",
    tier?: FactoryTestReport["tier"],
  ): Promise<{ text: string; structuredContent: Record<string, unknown> }> {
    await this.ready;
    const candidate = [...this.runs.values()].find(item => item.activeAgentId === agentId);
    if (!candidate) {
      throw new Error("仅当前活跃阶段的岗位会话可调用预览工具");
    }
    return this.enqueuePreview(candidate.id, async () => {
      return this.enqueue(candidate.id, async () => {
        const settings = await this.options.settings().catch(() => this.settings);
        this.settings = settings;
        if (!settings.previewEnabled) {
          throw new Error("当前已关闭软件工厂开发预览与验证功能");
        }
        const run = this.requireRun(candidate.id);
        if (run.status !== "running" || run.activeAgentId !== agentId) {
          throw new Error("当前任务状态或岗位轮次已变更，禁止历史会话操作预览环境");
        }
        const allowedStages = action === "status"
          ? ["implement", "rework", "test", "deliver", "review"]
          : ["implement", "rework", "test"];
        if (!allowedStages.includes(run.currentStageId)) {
          throw new Error(`当前阶段（${run.currentStageId}）不允许调用预览工具 ${action}`);
        }
        const plan = await this.previewClient.resolvePlan(run, settings.previewRuntimeMode);
        if (action === "status") {
          const status = await this.previewClient.getStatus(settings, run, plan);
          return {
            text: JSON.stringify({ previewEnv: status.previewEnv, testReport: run.testReport, logsTail: status.logsTail }),
            structuredContent: { previewEnv: status.previewEnv, testReport: run.testReport, logsTail: status.logsTail },
          };
        }
        if (action === "sync") {
          const epoch = this.bumpPreviewEpoch(run.id);
          let synced: NonNullable<FactoryRun["previewEnv"]>;
          try {
            synced = await this.previewClient.syncPreview(settings, run, plan);
          } catch (error) {
            if (error instanceof RemoteLeaseError) {
              await this.commit(applyPreviewEnv(run, this.preserveCleanVm(run.previewEnv, error.lease), now(), {
                event: "preview_failed",
                detail: "同步预览失败：" + error.message.slice(0, 200),
              }));
            }
            throw error;
          }
          if (this.previewEpochs.get(run.id) !== epoch) {
            await this.releaseSupersededSync(run.id, settings, synced, run);
            throw new Error("预览租约已变更，本次同步结果已回收");
          }
          const merged = this.preserveCleanVm(run.previewEnv, synced);
          const detail = merged.previewUrl
            ? `开发预览已刷新：${merged.previewUrl}`
            : "本机构建预览已刷新";
          const updated = await this.commit(applyPreviewEnv(run, merged, now(), { event: "preview_synced", detail }));
          return {
            text: JSON.stringify({ previewEnv: updated.previewEnv, testReport: updated.testReport }),
            structuredContent: { previewEnv: updated.previewEnv, testReport: updated.testReport },
          };
        }
        if (tier === "clean-vm") {
          const { previewEnv, testReport } = await this.previewClient.runLumeCleanVerify(settings, run, plan);
          const withEnv = applyPreviewEnv(run, previewEnv, now());
          const updated = await this.commit(applyTestReport(withEnv, testReport, now(), testReport.summary));
          return {
            text: JSON.stringify({ previewEnv: updated.previewEnv, testReport: updated.testReport }),
            structuredContent: { previewEnv: updated.previewEnv, testReport: updated.testReport },
          };
        }
        const report = await this.previewClient.runVerify(settings, run, tier ?? "fast", plan);
        const detail = `测试完成：通过 ${report.passed} · 失败 ${report.failed}${report.summary ? " · " + report.summary.slice(0, 120) : ""}`;
        const updated = await this.commit(applyTestReport(run, report, now(), detail));
        return {
          text: JSON.stringify({ previewEnv: updated.previewEnv, testReport: updated.testReport }),
          structuredContent: { previewEnv: updated.previewEnv, testReport: updated.testReport },
        };
      });
    });
  }

  async releaseWorkspacePreviews(workspaceId: string) {
    await this.ready;
    const targets = [...this.runs.values()].filter(run =>
      run.workspaceId === workspaceId && run.previewEnv && run.previewEnv.status !== "released",
    );
    for (const run of targets) {
      await this.previewAction({ runId: run.id, action: "release" }).catch(() => undefined);
    }
  }

  async probePreviewEnvironment(input: FactoryPreviewProbeInput) {
    await this.ready;
    const settings = await this.options.settings().catch(() => this.settings);
    this.settings = settings;
    return this.previewClient.probeEnvironment(input.mode, input.remoteDockerHost ?? settings.remoteDockerHost);
  }

  async close() {
    this.closed = true;
    if (this.previewReaper) {
      clearInterval(this.previewReaper);
      this.previewReaper = null;
    }
    this.notifyRunUpdated = undefined;
    for (const wake of this.permissionWakers) wake();
    for (const sub of this.subscribers) sub.stop();
    await Promise.allSettled([
      this.ready,
      ...this.previewQueues.values(),
      ...this.queues.values(),
      this.previewClient.close(),
    ]);
    await this.writes;
    this.executionToken.clear();
  }
}
