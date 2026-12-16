import { unresolvedWarning } from "../../shared/factory-report";
import type { PluginSurfaceProps, PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import {
  canRejectRework,
  factoryRunTitle,
  isTimeoutGate,
  manualCompleteTarget,
  reviewStopped,
  FACTORY_PANEL_ID, FACTORY_ROLES,
  FACTORY_ROLE_LABELS,
  FACTORY_STAGE_META,
  type FactoryControlRunInput,
  type FactoryGateKind,
  type FactoryGate,
  type FactoryResolveGateInput,
  type FactoryTimelineData,
  type FactoryProfileInfo,
  type FactoryRole,
  type FactoryRun,
  type FactoryRunStatus,
  type FactoryStageId,
  type FactoryStageStatus,
} from "../../shared/factory";
import { extractGateChoices, summarizeDecisionText } from "./format";

export const FLOW_MAIN_STAGES = [
  "intake", "design", "implement", "test", "deliver",
  "release_gate", "review", "close_gate", "closing", "completed",
] as const satisfies readonly FactoryStageId[];

export const FLOW_REWORK_LOOPS = [
  ["test", "rework", "test"],
  ["review", "rework", "test"],
] as const;

export type FactoryTone = "muted" | "success" | "warning" | "danger" | "info";

export type DerivedRunStatus = FactoryRunStatus | "permission" | "rework" | "completed_with_skips";
export type DerivedStageStatus = FactoryStageStatus | "unverified" | "stopping" | "stop_unconfirmed" | "permission" | "paused" | "completed_with_skips";

const STAGE_STATUS: Record<DerivedStageStatus, [string, FactoryTone]> = {
  stopping: ["停止中", "warning"],
  stop_unconfirmed: ["停止未确认", "danger"],
  permission: ["等待授权", "warning"],
  paused: ["已暂停", "warning"],
  completed_with_skips: ["已完成（跳过关键阶段）", "warning"],
  pending: ["待开始", "muted"],
  running: ["执行中", "info"],
  passed: ["已通过", "success"],
  unverified: ["待核验", "warning"],
  rework: ["需返工", "warning"],
  waiting_gate: ["待确认", "warning"],
  skipped: ["已跳过", "muted"],
  failed: ["失败", "danger"],
  canceled: ["已终止", "muted"],
};

const RUN_STATUS: Record<DerivedRunStatus, [string, FactoryTone]> = {
  stopping: ["停止中", "warning"],
  stop_unconfirmed: ["停止未确认", "danger"],
  permission: STAGE_STATUS.permission,
  rework: ["返工中", "warning"],
  completed_with_skips: STAGE_STATUS.completed_with_skips,
  running: ["运行中", "info"],
  waiting_gate: ["待确认", "warning"],
  paused: ["已暂停", "warning"],
  completed: ["已完成", "success"],
  failed: ["失败", "danger"],
  canceled: ["已终止", "muted"],
};

const GATE_LABELS: Record<FactoryGateKind, string> = {
  release: "发布确认",
  close: "合并与清理确认",
  rework_escalation: "超限返工确认",
  stage_approval: "阶段推进确认",
  manual_intervention: "人工介入",
  issue_confirm: "立项建单确认",
};

const ROLE_ICONS: Record<FactoryRole, string> = {
  supervisor: "Crown",
  architect: "Compass",
  lead: "Cpu",
  developer: "Code",
  tester: "FlaskConical",
  reviewer: "GitPullRequest",
  ops: "Wrench",
};

type StatusSource = FactoryRun | FactoryTimelineData;

export function deriveRunStatus(run: StatusSource): DerivedRunStatus {
  if (run.pendingPermission) return "permission";
  if (("pendingGate" in run ? run.pendingGate : run.pendingGateTitle) || run.status === "waiting_gate") return "waiting_gate";
  if (run.status === "paused" || run.status === "failed") return run.status;
  if (run.status === "running" && run.currentStageId === "rework") return "rework";
  if (run.status === "completed" && (run.skippedCoreStages.length ||
      ("stages" in run && run.stages.some(item => item.status === "skipped" && ["implement", "test"].includes(item.id))))) {
    return "completed_with_skips";
  }
  return run.status;
}

export function needsUserAttention(run: StatusSource) {
  return ["permission", "waiting_gate", "stopping", "stop_unconfirmed", "paused", "failed"].includes(deriveRunStatus(run));
}

export function deriveStageStatus(run: FactoryRun, stageId: FactoryStageId): DerivedStageStatus {
  const record = run.stages.find(item => item.id === stageId);
  if (stageId === run.currentStageId) {
    const derived = deriveRunStatus(run);
    return derived === "completed" ? "passed" : derived;
  }
  if (stageId === "design" && run.skipDesign && (!record || record.status === "pending")) return "skipped";
  if (stageId === "test" && record?.status === "passed" && unresolvedWarning(run)) return "unverified";
  return record?.status ?? "pending";
}

export function factoryPlatformName(run: Pick<FactoryRun, "issuePlatform" | "prUrl">) {
  if (run.issuePlatform) return run.issuePlatform === "github" ? "GitHub" : "Gitea";
  if (run.prUrl && /^https?:\/\/github\.com\//i.test(run.prUrl)) return "GitHub";
  if (run.prUrl && /^https?:\/\/[^/]+\/[^/]+\/[^/]+\/pulls\/\d+/i.test(run.prUrl)) return "Gitea";
  return "代码托管平台";
}

export function stageTitle(run: Pick<FactoryRun, "issuePlatform" | "prUrl">, id: FactoryStageId) {
  if (id !== "review") return FACTORY_STAGE_META[id].title;
  const platform = factoryPlatformName(run);
  return platform === "代码托管平台" ? "代码评审" : `${platform} 评审`;
}

export function navigateFactoryAgent(
  { workspaceId, agentId, serverId }: { workspaceId: string; agentId: string; serverId?: string },
  navigation: PluginSurfaceProps["navigation"], openPanel: () => void, overview: boolean,
  workspaceArchived = false,
) {
  if (overview || workspaceArchived) {
    if (!navigation || !serverId) throw new Error("无法定位岗位所属主机");
    try {
      navigation.openAgent({ serverId, agentId });
    } catch (error) {
      if (workspaceArchived) throw error;
      openPanel();
      navigation.openWorkspace({ serverId, workspaceId });
    }
    return;
  }
  try {
    openPanel();
  } catch (error) {
    if (!navigation) throw error;
    navigation.openAgent({ serverId, agentId });
  }
}

export function permissionDisabled(
  run: FactoryRun,
  readOnly: boolean,
  submitting: boolean,
  workspaceArchived = false,
) {
  return readOnly || submitting || workspaceArchived || run.status !== "running" || !run.pendingPermission ||
    run.activeAgentId !== run.pendingPermission.agentId || run.currentRole !== run.pendingPermission.role;
}

export function isWorkspaceArchived(liveWorkspace: boolean | null, hostOnline: boolean) {
  return liveWorkspace === false || (hostOnline && liveWorkspace === null);
}

export function isRunWorkspaceArchived(
  workspaceId: string,
  activeWorkspaceIds: ReadonlySet<string>,
  hostOnline: boolean,
) {
  return hostOnline && !activeWorkspaceIds.has(workspaceId);
}

export function partitionProjectRuns(
  runs: readonly FactoryRun[],
  workspaceId: string,
  projectNames: readonly (string | null | undefined)[] = [],
) {
  const sorted = [...runs].sort(newestRunsFirst);
  const workspaceRuns = sorted.filter(run => run.workspaceId === workspaceId);
  const matchedProjects = new Set(
    [...projectNames, ...workspaceRuns.map(run => run.projectName)]
      .map(name => name?.trim() ?? "")
      .filter(Boolean),
  );
  const projectRuns = matchedProjects.size
    ? sorted.filter(run => run.workspaceId !== workspaceId && matchedProjects.has(run.projectName.trim()))
    : [];
  return { workspaceRuns, projectRuns };
}

export function gateActionKinds(
  gate: FactoryGate,
  workspaceArchived = false,
  canManualComplete = false,
  canResumeWorker = false,
  canLocalComplete = false,
): FactoryResolveGateInput["action"][] {
  const allowManualComplete = canManualComplete &&
    (gate.kind === "close" || (gate.kind === "manual_intervention" && gate.stageId === "closing"));
  if (workspaceArchived) {
    return allowManualComplete ? ["complete_verified", "cancel"] : ["cancel"];
  }
  const allowResume = canResumeWorker && gate.kind === "manual_intervention" && !reviewStopped(gate);
  const allowLocalComplete = canLocalComplete &&
    (gate.kind === "release" || (gate.kind === "manual_intervention" && gate.stageId === "review"));
  const actions: FactoryResolveGateInput["action"][] = [];
  if (allowResume && isTimeoutGate(gate)) actions.push("resume");
  if (!reviewStopped(gate)) actions.push("approve");
  if (allowResume && !isTimeoutGate(gate)) actions.push("resume");
  if (allowManualComplete && gate.kind === "manual_intervention") actions.push("complete_verified");
  if (allowLocalComplete) actions.push("complete_local");
  if (gate.kind === "issue_confirm") actions.push("skip");
  if (canRejectRework(gate)) actions.push("reject_rework");
  actions.push("cancel");
  return actions;
}

export function controlActionKinds(
  run: Pick<FactoryRun, "status" | "currentStageId" | "pendingGate" | "stopIntent" | "stoppedAttempt" | "detached" | "pendingHandoff">,
  workspaceArchived = false,
  canManualComplete = false,
): FactoryControlRunInput["action"][] {
  if (run.status === "stopping") return [];
  if (run.status === "stop_unconfirmed") return [run.stopIntent ?? "pause"];
  if (run.pendingHandoff && run.status === "paused") return ["finish_handoff", "abandon_handoff"];
  const meta = FACTORY_STAGE_META[run.currentStageId];
  if (run.status === "completed" || run.status === "canceled" || run.pendingGate || meta.isGate || meta.isTerminal) {
    return [];
  }
  const allowManualComplete = canManualComplete && run.currentStageId === "closing" &&
    (run.status === "paused" || run.status === "failed" || (workspaceArchived && run.status === "running"));
  if (workspaceArchived) {
    return allowManualComplete ? ["complete_verified", "cancel"] : ["cancel"];
  }
  const actions: FactoryControlRunInput["action"][] = [];
  if (run.status === "running" || run.detached) actions.push("pause");
  if (run.status === "paused" && !run.stoppedAttempt) actions.push("resume");
  if (run.currentStageId !== "review" || run.stoppedAttempt) actions.push("retry_stage");
  if (allowManualComplete) actions.push("complete_verified");
  if (!["review", "closing"].includes(run.currentStageId)) actions.push("skip_stage");
  actions.push("cancel");
  return actions;
}

const HISTORY_EVENT_LABELS: Record<string, string> = {
  stopping: "停止中",
  stop_unconfirmed: "停止未确认",
  detached: "等待接回",
  stage_started: "开始阶段",
  agent_bound: "分配岗位",
  permission_requested: "请求授权",
  waiting_gate: "等待确认",
  approve: "已批准",
  issue_approve: "批准建单",
  issue_skip: "跳过建单",
  issue_created: "已创建 Issue",
  issue_bound: "已关联 Issue",
  issue_lookup_failed: "关联 Issue 核验失败",
  issue_skipped: "已跳过建单",
  reject_rework: "打回返工",
  rework: "需返工",
  changes_requested: "评审要求修改",
  proceed: "阶段完成",
  pass: "验收通过",
  ready: "交付就绪",
  approved: "评审通过",
  blocked: "阻塞待处理",
  escalate: "需人工升级",
  failed: "执行失败",
  pause: "已暂停",
  resume: "已恢复",
  retry_stage: "重试阶段",
  skip_stage: "跳过阶段",
  supplement: "补充说明",
  canceled: "已终止",
  manual_complete: "人工核验完成",
  local_complete: "本地交付结案",
  completed: "已完成",
  workspace_archived: "已归档工作区",
  workspace_archive_skipped: "已保留工作区",
  workspace_archive_failed: "归档工作区失败",
  preview_synced: "开发预览已同步",
  preview_verified: "预览验证完成",
  preview_failed: "开发预览异常",
  preview_released: "已释放预览环境",
  demo_deployed: "主干演示已更新",
  demo_deploy_failed: "主干演示更新异常",
};

export function historyEventLabel(event: string) {
  return HISTORY_EVENT_LABELS[event] ?? event;
}

export function localCheckHint(tester?: FactoryProfileInfo) {
  return (tester?.modeId === "plan" ? "测试岗位当前为 Plan 模式，需人工授权。" : "") +
    "仅 Gemini Auto 可自动审核。项目测试会执行仓库代码，仅在可信工作区开启。";
}

export function runTitle(run: FactoryRun) {
  return factoryRunTitle(run);
}

export function formatDetailSubtitle(run: FactoryRun): string {
  const title = runTitle(run);
  const rawTitle = run.title.trim();
  const titleStem = rawTitle.replace(/(?:…|\.{3})$/, "").trim();
  const suffix = run.id ? " · " + run.id.slice(0, 6) : "";
  const suffixIndex = suffix ? title.indexOf(suffix) : -1;
  const prefixBase = suffixIndex > 0 ? title.slice(0, suffixIndex).trim() : "";
  const maxBaseLength = 48 - suffix.length;
  const matchesDefaultPrefix = (name: string) => {
    if (!name || !prefixBase) return false;
    if (name === prefixBase) return true;
    if (maxBaseLength > 0 && name.length > maxBaseLength) {
      const truncated = name.slice(0, maxBaseLength).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
      if (truncated && prefixBase === truncated) return true;
    }
    return false;
  };
  const project = run.projectName.trim();
  const workspace = run.workspaceName.trim();
  const parts: string[] = [];
  if (project && !title.includes(project) && !matchesDefaultPrefix(project)) parts.push(project);
  const workspaceDuplicatesTitle = Boolean(
    workspace && (
      workspace === rawTitle ||
      title.includes(workspace) ||
      matchesDefaultPrefix(workspace) ||
      (titleStem.length >= 8 && workspace.startsWith(titleStem))
    ),
  );
  if (workspace && workspace !== project && !workspaceDuplicatesTitle) parts.push(workspace);
  return parts.join(" / ");
}

export function safeFactoryUrl(value: string) {
  if (!/^https?:\/\/[^/?#]/i.test(value) || /[\s<>\\\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.hostname && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

const detachedStatus: [string, FactoryTone] = ["待接回", "warning"];
export const stageStatusPresentation = (run: FactoryRun, id: FactoryStageId) =>
  run.detached && id === run.currentStageId ? detachedStatus : STAGE_STATUS[deriveStageStatus(run, id)];
export const runStatusPresentation = (run: StatusSource) => run.detached ? detachedStatus : RUN_STATUS[deriveRunStatus(run)];
export const gateKindLabel = (kind: FactoryGateKind) => GATE_LABELS[kind];
export const roleIcon = (role: FactoryRole) => ROLE_ICONS[role];

export function isActiveRun(run: FactoryRun): boolean {
  return ["permission", "waiting_gate", "stopping", "stop_unconfirmed", "paused", "running", "rework"].includes(deriveRunStatus(run));
}

export function newestRunsFirst(left: FactoryRun, right: FactoryRun): number {
  return Date.parse(right.updatedAt) - Date.parse(left.updatedAt) ||
    Date.parse(right.createdAt) - Date.parse(left.createdAt);
}

export function pickWorkspaceRun(runs: readonly FactoryRun[], workspaceId: string): FactoryRun | null {
  return runs.filter(run => run.workspaceId === workspaceId).sort((left, right) =>
    Number(isActiveRun(right)) - Number(isActiveRun(left)) || newestRunsFirst(left, right),
  )[0] ?? null;
}

export function formatElapsed(startedAt: string | null, finishedAt: string | null, nowMs: number): string {
  if (!startedAt) return "—";
  const seconds = Math.floor(((finishedAt ? Date.parse(finishedAt) : nowMs) - Date.parse(startedAt)) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分 ${seconds % 60} 秒`;
}

export function buildRosterCards(
  run: FactoryRun,
  profiles: readonly FactoryProfileInfo[],
  roleBindings: Partial<Record<FactoryRole, string | null>>,
  nowMs = Date.now(),
  resolvedBindings: Partial<Record<FactoryRole, string | null>> = {},
) {
  return FACTORY_ROLES.map(role => {
    const agent = run.roleAgents[role];
    const profileId = roleBindings[role] ?? null;
    const configured = profiles.find(item => item.id === profileId);
    const profile = configured ?? profiles.find(item => item.id === (resolvedBindings[role] ?? agent?.profileId));
    const current = isActiveRun(run) && role === run.currentRole;
    const records = run.stages.filter(record =>
      !FACTORY_STAGE_META[record.id].isTerminal && record.role === role && (record.startedAt || record.agentId),
    ).sort((left, right) => {
      const timestamp = (value: string | null) => value ? Date.parse(value) : 0;
      return timestamp(right.startedAt) - timestamp(left.startedAt);
    });
    const latest = records.find(record => current && record.id === run.currentStageId) ?? records[0];
    const historical = run.history.findLast(entry =>
      !FACTORY_STAGE_META[entry.stageId].isTerminal && entry.role === role && entry.agentId,
    );
    return {
      role,
      label: FACTORY_ROLE_LABELS[role],
      icon: roleIcon(role),
      current,
      binding: profileId === null ? "自动匹配" : configured?.name ?? `不可用的岗位预设（${profileId}）`,
      profileName: agent?.profileName ?? profile?.name ?? null,
      model: agent?.model || profile?.model || null,
      provider: agent?.provider || profile?.provider || null,
      agentId: (current ? run.activeAgentId : null) ?? agent?.agentId ?? latest?.agentId ?? historical?.agentId ?? null,
      status: current ? deriveRunStatus(run) : agent?.status ?? null,
      stageId: current ? run.currentStageId : latest?.id ?? historical?.stageId ?? null,
      elapsed: formatElapsed(latest?.startedAt ?? null, latest?.finishedAt ?? null,
        current && run.status === "running" && latest?.id === run.currentStageId ? nowMs : Date.parse(run.updatedAt)),
    };
  });
}

export function buildFlowView(run: FactoryRun) {
  const stages = new Map(run.stages.map(record => [record.id, record]));
  const node = (id: FactoryStageId) => {
    const record = stages.get(id) ?? null;
    const meta = FACTORY_STAGE_META[id];
    const current = id === run.currentStageId;
    const status = deriveStageStatus(run, id);
    const [label, tone] = STAGE_STATUS[status];
    return {
      id, record, status, label, tone, current, title: stageTitle(run, id), gate: Boolean(meta.isGate),
      role: current ? run.currentRole : record?.role ?? meta.defaultRole,
    };
  };
  const nodes = FLOW_MAIN_STAGES.map(node);
  const lastRejection = run.history.findLast(entry =>
    ["rework", "changes_requested", "reject_rework"].includes(entry.event),
  );
  const reworkRecord = stages.get("rework");
  const testRecord = stages.get("test");
  const onRework = run.currentStageId === "rework" || run.pendingGate?.nextStageId === "rework" ||
    (run.currentStageId === "test" && reworkRecord?.status === "passed" &&
      testRecord?.reworkRound === run.reworkCount && run.reworkCount > 0);
  const reworkActive = run.status !== "completed" && run.status !== "canceled" && onRework;
  const loops = FLOW_REWORK_LOOPS.map(([from, via, to]) => {
    const rejection = run.history.findLast(entry =>
      entry.stageId === from && ["rework", "changes_requested", "reject_rework"].includes(entry.event),
    );
    const source = stages.get(from);
    return {
      from, via, to,
      active: reworkActive &&
        (lastRejection ? lastRejection.stageId === from : source?.status === "rework"),
      used: Boolean(rejection || source?.status === "rework"),
      summary: rejection?.detail ?? (source?.status === "rework" ? source.summary ?? source.findings[0] : null),
    };
  });
  return {
    nodes,
    connections: nodes.slice(1).map((next, index) => {
      const previous = nodes[index];
      const tone: FactoryTone = next.current ? next.tone
        : previous.status === "passed" && next.status === "passed" ? "success" : "muted";
      return { from: previous.id, to: next.id, tone };
    }),
    rework: {
      ...node("rework"),
      active: reworkActive,
      loops,
      round: `${run.reworkCount} / ${run.maxAutoRework}`,
      summary: lastRejection?.detail ?? loops.find(loop => loop.active)?.summary ??
        loops.find(loop => loop.summary)?.summary ?? null,
    },
  };
}

export function buildFlowGrid(flow: ReturnType<typeof buildFlowView>, width: number, compact: boolean) {
  const connectorWidth = 20;
  const minTileWidth = 144;
  const maxColumns = compact || width < 500 ? 2 : 5;
  const columns = Math.min(maxColumns, Math.max(1, Math.floor((width + connectorWidth) / (minTileWidth + connectorWidth))));
  const tileWidth = width > 0 ? (width - (columns - 1) * connectorWidth) / columns : undefined;
  const rows = Array.from({ length: Math.ceil(flow.nodes.length / columns) }, (_, rowIndex) => {
    const start = rowIndex * columns;
    const end = Math.min(start + columns, flow.nodes.length);
    return {
      items: flow.nodes.slice(start, end).map((node, offset) => {
        const index = start + offset;
        return { node, index, connector: index + 1 < end ? flow.connections[index] : undefined };
      }),
      nextRowConnector: end < flow.nodes.length ? flow.connections[end - 1] : undefined,
    };
  });
  return { rows, tileWidth, connectorWidth, columns };
}

export function summarizeWorkspaceBadge(run: FactoryRun | null | undefined) {
  if (!run) return null;
  const derived = deriveRunStatus(run);
  if (derived === "failed") return { label: "工厂 · 失败", tone: "danger" as const, icon: "AlertTriangle" };
  if (!isActiveRun(run)) return null;
  if (run.pendingPermission) {
    return {
      label: `工厂 · ${FACTORY_ROLE_LABELS[run.pendingPermission.role]}待授权`,
      tone: "warning" as const,
      icon: "ShieldCheck",
    };
  }
  if (derived === "waiting_gate") {
    return { label: "工厂 · 待确认", tone: "warning" as const, icon: "ShieldCheck" };
  }
  if (derived === "stopping" || derived === "stop_unconfirmed") {
    return { label: "工厂 · " + RUN_STATUS[derived][0], tone: RUN_STATUS[derived][1], icon: "AlertTriangle" };
  }
  if (derived === "paused") {
    return { label: run.detached ? "工厂 · 待接回" : "工厂 · 已暂停", tone: "warning" as const, icon: "Pause" };
  }
  if (derived === "rework") {
    return { label: `工厂 · 返工 ${run.reworkCount}/${run.maxAutoRework}`, tone: "warning" as const, icon: "RotateCcw" };
  }
  return { label: `工厂 · ${stageTitle(run, run.currentStageId)}`, tone: "info" as const, icon: "Factory" };
}

export function showStartedFactory(layout: PluginWorkspaceLayout, providerAgentId: string) {
  const { tabs, focusedTabId } = layout.get();
  const launcher = tabs.find(tab => tab.id === focusedTabId && tab.panelId === "paseo/agent" &&
    tab.params.agentId === providerAgentId && !tab.modified);
  const board = layout.open({ panelId: FACTORY_PANEL_ID }, { placement: { type: launcher ? "focused" : "beside" } });
  if (launcher && board.tabId !== launcher.id) layout.close(launcher.id);
}

export function gateDecision(runId: string, gate: FactoryGate, action: FactoryResolveGateInput["action"],
  note: string, publicNote: string, cleanup: boolean): FactoryResolveGateInput {
  const input: FactoryResolveGateInput = { runId, gateId: gate.id, action, note: note.trim() || undefined };
  if (action === "approve" && gate.kind === "issue_confirm" && publicNote.trim()) input.publicNote = publicNote.trim();
  if ((action === "approve" || action === "complete_verified") && gate.allowCleanupToggle) input.cleanupWorktree = cleanup;
  return input;
}

export type DecisionFact = {
  label: string;
  tone?: FactoryTone;
};

export type DecisionBrief = {
  headline: string;
  facts: DecisionFact[];
  summary: string;
  detailLines: string[];
  hasMoreDetails: boolean;
};

export const FACTORY_COPY = {
  desk: "待处理",
  all: "全部任务",
  pending: "待处理",
  running: "进行中",
  done: "已完成",
  emptyTitle: "暂无待处理任务",
  detailsOpen: "收起详情",
  detailsClosed: "展开详情",
  note: "添加处理意见",
  publicNote: "添加公开说明",
  more: "更多操作",
  prev: "上一项",
  next: "下一项",
  filterToggle: "筛选与清理",
  ctaReview: "去处理",
  ctaBoard: "查看详情",
  openWorkspace: "打开工作区",
  cancel: "终止任务",
  skipStage: "跳过当前阶段",
  pause: "暂停任务",
  resume: "继续任务",
  resumeWorker: "继续等待原岗位",
  retryStage: "重试当前阶段",
  allow: "允许本次",
  deny: "拒绝",
  approveRelease: "推送并创建 PR",
  approveIssue: "创建 Issue 并继续",
  approveClose: "合并 PR 并完成",
  approveCloseGitea: "核验合并并完成",
  approveCloseUnverified: "人工核对合并状态",
  approveReworkEscalation: "允许再返工一轮",
  approveStage: "批准并继续",
  skipIssue: "跳过建单并继续",
  rejectRework: "退回返工",
  completeVerified: "核验合并并完成",
  completeLocal: "本地交付结案",
} as const;

function dedupeLines(values: readonly (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      lines.push(trimmed);
    }
  }
  return lines;
}

function previousStageRecord(run: FactoryRun, stageId: FactoryStageId) {
  if (stageId === "rework") {
    return run.stages.find(item => item.id === "review" && item.status === "rework") ??
      run.stages.find(item => item.id === "test" && item.status === "rework") ??
      run.stages.find(item => item.id === "test") ?? null;
  }
  const index = FLOW_MAIN_STAGES.indexOf(stageId);
  if (index <= 0) return null;
  for (let i = index - 1; i >= 0; i--) {
    const id = FLOW_MAIN_STAGES[i];
    if (deriveStageStatus(run, id) === "skipped") continue;
    const record = run.stages.find(item => item.id === id);
    if (record) return record;
  }
  return null;
}

export function buildDecisionBrief(run: FactoryRun, _workspaceArchived = false): DecisionBrief {
  if (run.pendingPermission) {
    const perm = run.pendingPermission;
    const desc = summarizeDecisionText(perm.description);
    const facts: DecisionFact[] = [];
    if (perm.name.trim() && perm.name.trim() !== perm.title.trim()) {
      facts.push({ label: perm.name.trim(), tone: "muted" });
    }
    return {
      headline: perm.title,
      facts,
      summary: desc.brief,
      detailLines: dedupeLines([perm.name, perm.description]),
      hasMoreDetails: desc.truncated || Boolean(perm.description?.trim()),
    };
  }

  if (run.pendingGate) {
    const gate = run.pendingGate;
    const stage = run.stages.find(item => item.id === gate.stageId);

    if (gate.kind === "issue_confirm") {
      const target = gate.issueTarget;
      const facts: DecisionFact[] = [];
      if (target) {
        facts.push({ label: target.issuePlatform === "github" ? "GitHub" : "Gitea", tone: "info" });
        facts.push({ label: `${target.host}/${target.slug}`, tone: "muted" });
        facts.push(
          target.repoVisibility === "private" ? { label: "私有仓库", tone: "warning" }
            : target.repoVisibility === "public" ? { label: "公开仓库", tone: "danger" }
              : { label: "可见性未知", tone: "danger" },
        );
      }
      const autoFailed = gate.summary.startsWith("自动建单失败");
      if (autoFailed) facts.push({ label: "自动建单失败", tone: "danger" });
      const gateSummary = summarizeDecisionText(gate.summary);
      const summary = autoFailed ? gateSummary.brief : target ? (
        target.repoVisibility === "public" ? "拟在公开仓库创建关联 Issue，确认后继续推进。"
          : target.repoVisibility === "private" ? "拟在私有仓库创建关联 Issue，确认后继续推进。"
            : "目标仓库可见性未知，确认创建关联 Issue 后继续推进。"
      ) : gateSummary.brief;
      const detailLines = dedupeLines([target?.body]);
      return {
        headline: target ? target.title : gate.title,
        facts,
        summary,
        detailLines,
        hasMoreDetails: detailLines.length > 0 || gateSummary.truncated,
      };
    }

    if (gate.kind === "release") {
      const changedFiles = new Set<string>();
      for (const item of run.stages) {
        if (item.id === "implement" || item.id === "rework" || item.id === "deliver") {
          for (const file of item.artifacts.changedFiles) {
            const trimmed = file.trim();
            if (trimmed) changedFiles.add(trimmed);
          }
        }
      }
      const facts: DecisionFact[] = [];
      if (changedFiles.size > 0) facts.push({ label: `改动 ${changedFiles.size} 文件`, tone: "info" });
      const testStage = run.stages.find(item => item.id === "test");
      const verifications = testStage?.artifacts.verificationCommands.filter(cmd => cmd.trim()).length ?? 0;
      const skippedCore = run.skippedCoreStages.length > 0 ||
        run.stages.some(item => item.status === "skipped" && (item.id === "implement" || item.id === "test"));
      if (skippedCore) facts.push({ label: "已跳过关键阶段", tone: "warning" });
      const warning = unresolvedWarning(run);
      if (warning) {
        facts.push({ label: warning, tone: "warning" });
      } else if (testStage?.status === "passed") {
        facts.push(verifications > 0
          ? { label: `测试通过 · ${verifications} 条验证`, tone: "success" }
          : { label: "未附验证命令", tone: "warning" });
      } else if (testStage && testStage.status !== "skipped" && testStage.status !== "pending") {
        const [label, tone] = STAGE_STATUS[deriveStageStatus(run, "test")];
        facts.push(verifications > 0
          ? { label: `${label} · ${verifications} 条验证`, tone }
          : { label: "未附验证命令", tone: "warning" });
      }
      if (run.issueNumber !== null) facts.push({ label: `Issue #${run.issueNumber}`, tone: "info" });
      if (run.previewEnv?.status === "ready") {
        facts.push({ label: run.previewEnv.hotReload ? "热预览已就绪" : "预览已就绪", tone: "success" });
      } else if (run.previewEnv?.status === "failed") {
        facts.push({ label: "预览异常", tone: "danger" });
      }
      if (run.testReport) {
        facts.push(run.testReport.failed > 0 || run.testReport.status === "failed"
          ? { label: `验证失败 ${run.testReport.failed}`, tone: "danger" }
          : { label: `验证通过 ${run.testReport.passed}`, tone: "success" });
      }
      const gateSummary = summarizeDecisionText(gate.summary);
      const detailLines = dedupeLines([run.deliveryReport, gate.summary, ...(stage?.findings ?? [])]);
      return {
        headline: run.prTitle?.trim() || run.title,
        facts,
        summary: warning ?? gateSummary.brief,
        detailLines,
        hasMoreDetails: gateSummary.truncated || Boolean(run.deliveryReport?.trim() || run.prBody?.trim()) ||
          (stage?.findings.length ?? 0) > 0,
      };
    }

    if (gate.kind === "close") {
      const target = gate.mergeTarget;
      const verified = Boolean(target?.origin && target.issue !== undefined);
      const facts: DecisionFact[] = [];
      if (verified && target) {
        const platform = target.platform === "gitea" ? "Gitea"
          : target.platform === "github" ? "GitHub" : factoryPlatformName(run);
        facts.push({ label: platform, tone: "info" });
        facts.push({ label: `SHA ${target.sha.slice(0, 8)}`, tone: "muted" });
        facts.push({ label: `评审 #${target.reviewId}`, tone: "success" });
        facts.push(target.issue
          ? { label: `关联 #${target.issue.number}`, tone: "info" }
          : { label: "无关联 Issue", tone: "muted" });
      } else {
        facts.push({ label: "未核实合并目标", tone: "danger" });
      }
      const gateSummary = summarizeDecisionText(gate.summary);
      const summary = !verified
        ? "未核实合并目标，仅可进入人工核对，不授权自动合并。"
        : target?.platform === "gitea"
          ? "Gitea 仅回读合并状态，合并操作须人工执行。"
          : gateSummary.brief || "评审已通过并核实合并目标，确认后执行合并与收尾。";
      const detailLines = dedupeLines([gate.summary]);
      return {
        headline: target ? `PR #${target.number} · ${target.repo}` : gate.title,
        facts,
        summary,
        detailLines,
        hasMoreDetails: gateSummary.truncated || detailLines.length > 0,
      };
    }

    if (gate.kind === "rework_escalation") {
      const facts: DecisionFact[] = [{ label: `返工 ${run.reworkCount} / ${run.maxAutoRework}`, tone: "warning" }];
      const gateSummary = summarizeDecisionText(gate.summary);
      const detailLines = dedupeLines([gate.summary, ...(stage?.findings ?? [])]);
      return {
        headline: gate.title,
        facts,
        summary: gateSummary.brief,
        detailLines,
        hasMoreDetails: gateSummary.truncated || (stage?.findings.length ?? 0) > 0,
      };
    }

    if (gate.kind === "stage_approval") {
      const role = stage?.role ?? run.currentRole;
      const facts: DecisionFact[] = [{ label: FACTORY_ROLE_LABELS[role], tone: "muted" }];
      const prev = previousStageRecord(run, gate.stageId);
      const prevFiles = prev?.artifacts.changedFiles.filter(file => file.trim()).length ?? 0;
      const prevVerifications = prev?.artifacts.verificationCommands.filter(cmd => cmd.trim()).length ?? 0;
      if (prevFiles > 0) facts.push({ label: `改动 ${prevFiles} 文件`, tone: "info" });
      if (prevVerifications > 0) facts.push({ label: `${prevVerifications} 条验证`, tone: "success" });
      if (run.reworkCount > 0) facts.push({ label: `返工 ${run.reworkCount} / ${run.maxAutoRework}`, tone: "warning" });
      const gateSummary = summarizeDecisionText(gate.summary);
      const detailLines = dedupeLines([gate.summary, ...(stage?.findings ?? [])]);
      return {
        headline: `确认进入${stageTitle(run, gate.stageId)}`,
        facts,
        summary: gateSummary.brief,
        detailLines,
        hasMoreDetails: gateSummary.truncated || (stage?.findings.length ?? 0) > 0,
      };
    }

    const parsed = extractGateChoices(gate.summary);
    const target = manualCompleteTarget(run);
    const facts: DecisionFact[] = [{ label: stageTitle(run, gate.stageId), tone: "muted" }];
    if (reviewStopped(gate)) facts.push({ label: "PR 已关闭或合并", tone: "danger" });
    if ((stage?.attempt ?? 0) > 1) facts.push({ label: `第 ${stage!.attempt} 次`, tone: "warning" });
    if (target) {
      facts.push({ label: `PR #${target.number}`, tone: "info" });
      facts.push({ label: `SHA ${target.sha.slice(0, 8)}`, tone: "muted" });
    }
    const leadSummary = summarizeDecisionText(parsed.lead || gate.summary);
    const detailLines = dedupeLines([gate.summary, ...(stage?.findings ?? [])]);
    return {
      headline: gate.title,
      facts,
      summary: leadSummary.brief,
      detailLines,
      hasMoreDetails: leadSummary.truncated || parsed.choices.length > 0 ||
        Boolean(parsed.tail.trim()) || (stage?.findings.length ?? 0) > 0,
    };
  }

  const stage = run.stages.find(item => item.id === run.currentStageId);
  const target = manualCompleteTarget(run);
  const interrupted = run.status === "paused" || run.status === "failed";
  const headline = interrupted
    ? `${stageTitle(run, run.currentStageId)} · ${FACTORY_ROLE_LABELS[run.currentRole]}`
    : runTitle(run);
  const facts: DecisionFact[] = interrupted
    ? []
    : [{ label: FACTORY_ROLE_LABELS[run.currentRole], tone: "muted" }];
  if (target) facts.push({ label: `PR #${target.number}`, tone: "info" });
  const rawSummary = stage?.error || stage?.summary || run.history.at(-1)?.detail || "";
  const summarized = summarizeDecisionText(rawSummary);
  const detailLines = dedupeLines([stage?.error, stage?.summary, ...(stage?.findings ?? [])]);
  return {
    headline,
    facts,
    summary: summarized.brief,
    detailLines,
    hasMoreDetails: summarized.truncated || (stage?.findings.length ?? 0) > 0 || detailLines.length > 1,
  };
}

export function runProgressFraction(run: FactoryRun): { completed: number; total: number; ratio: number } {
  const activeStages = FLOW_MAIN_STAGES.filter(id => deriveStageStatus(run, id) !== "skipped");
  const total = Math.max(1, activeStages.length);
  if (run.status === "completed") {
    return { completed: total, total, ratio: 1 };
  }
  const passed = activeStages.filter(id => deriveStageStatus(run, id) === "passed").length;
  let completed = passed;
  if (completed === 0 && run.stages.length === 0) {
    const currentId = run.currentStageId === "rework" ? "test" : run.currentStageId;
    const index = activeStages.indexOf(currentId as typeof activeStages[number]);
    if (index > 0) completed = index;
  }
  const bounded = Math.min(total, Math.max(0, completed));
  return { completed: bounded, total, ratio: bounded / total };
}

export function formatRunProgressSummary(run: FactoryRun): string {
  const progress = runProgressFraction(run);
  if (run.status === "completed") {
    const skipped = FLOW_MAIN_STAGES.length - progress.total;
    return skipped > 0
      ? `已完成 · 共通过 ${progress.completed} / ${progress.total} 阶段（跳过 ${skipped} 阶）`
      : `已完成 · 共历经 ${progress.total} 阶段`;
  }
  if (run.status === "canceled") {
    return `已终止于 ${stageTitle(run, run.currentStageId)} · ${progress.completed} / ${progress.total} 阶段`;
  }
  return `${progress.completed} / ${progress.total} 阶段 · ${stageTitle(run, run.currentStageId)} · ${FACTORY_ROLE_LABELS[run.currentRole]}`;
}

export function formatRunStageSummary(
  run: Pick<
    FactoryRun,
    | "status"
    | "currentStageId"
    | "currentRole"
    | "reworkCount"
    | "maxAutoRework"
    | "issuePlatform"
    | "prUrl"
    | "createdAt"
    | "updatedAt"
    | "completedAt"
  > | FactoryTimelineData,
): string {
  if (run.status === "completed") {
    if ("createdAt" in run) {
      const total = formatElapsed(run.createdAt, run.completedAt ?? run.updatedAt, Date.parse(run.updatedAt));
      if (total !== "—") {
        return run.reworkCount > 0
          ? `总耗时 ${total} · 历史返工 ${run.reworkCount} 轮`
          : `总耗时 ${total} · 一次通过`;
      }
    }
    return run.reworkCount > 0 ? `已完成 · 历史返工 ${run.reworkCount} 轮` : "已完成";
  }
  const stage = stageTitle("issuePlatform" in run ? run : { issuePlatform: null, prUrl: null }, run.currentStageId);
  if (run.status === "canceled") {
    return run.reworkCount > 0 ? `终止于 ${stage} · 返工 ${run.reworkCount} 轮` : `终止于 ${stage}`;
  }
  const base = `${stage} · ${FACTORY_ROLE_LABELS[run.currentRole]}`;
  return run.reworkCount > 0 ? `${base} · 返工 ${run.reworkCount}/${run.maxAutoRework}` : base;
}

export function formatRunElapsed(run: FactoryRun, nowMs: number): string | null {
  if (run.status === "completed" || run.status === "canceled") {
    const total = formatElapsed(run.createdAt, run.completedAt ?? run.updatedAt, Date.parse(run.updatedAt));
    return total === "—" ? null : `总耗时 ${total}`;
  }
  const stage = run.stages.find(item => item.id === run.currentStageId);
  if (run.status === "waiting_gate" || (FACTORY_STAGE_META[run.currentStageId].isGate && !stage?.finishedAt)) {
    const waitingSince = run.pendingGate?.createdAt ?? stage?.startedAt ?? run.updatedAt;
    const elapsed = formatElapsed(waitingSince, null, nowMs);
    return elapsed === "—" ? null : `已等待 ${elapsed}`;
  }
  if (!stage?.startedAt) return null;
  const running = run.status === "running" && !stage.finishedAt;
  const elapsed = formatElapsed(stage.startedAt, stage.finishedAt, running ? nowMs : Date.parse(run.updatedAt));
  return elapsed === "—" ? null : `耗时 ${elapsed}`;
}

export function formatStageElapsedLabel(run: FactoryRun, stageId: FactoryStageId, nowMs: number): string | null {
  const meta = FACTORY_STAGE_META[stageId];
  if (meta.isTerminal) {
    if (run.status !== "completed" && run.status !== "canceled") return null;
    const total = formatElapsed(run.createdAt, run.completedAt ?? run.updatedAt, Date.parse(run.updatedAt));
    return total === "—" ? null : `总耗时 ${total}`;
  }
  const stage = run.stages.find(item => item.id === stageId);
  if (
    run.currentStageId === stageId &&
    (run.status === "waiting_gate" ||
      (meta.isGate && run.status !== "completed" && run.status !== "canceled" && !stage?.finishedAt))
  ) {
    const waitingSince = run.pendingGate?.createdAt ?? stage?.startedAt ?? run.updatedAt;
    const elapsed = formatElapsed(waitingSince, null, nowMs);
    return elapsed === "—" ? null : `已等待 ${elapsed}`;
  }
  if (!stage?.startedAt) return null;
  const running = run.status === "running" && run.currentStageId === stageId && !stage.finishedAt;
  const elapsed = formatElapsed(stage.startedAt, stage.finishedAt, running ? nowMs : Date.parse(run.updatedAt));
  if (elapsed === "—") return null;
  if (meta.isGate && elapsed === "0 秒") return null;
  return `耗时 ${elapsed}`;
}
