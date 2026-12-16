import { unresolvedWarning } from "../../shared/factory-report";
import { appointedProfile, effectiveAppointment, FACTORY_ROLE_LABELS, type FactoryOverviewSnapshot, type FactoryRole, type FactoryRun } from "../../shared/factory";
import {
  FACTORY_COPY, deriveRunStatus, formatDetailSubtitle, isActiveRun, isRunWorkspaceArchived,
  needsUserAttention, newestRunsFirst, runTitle, stageTitle, type FactoryTone,
} from "./model";
import { isPreviewReady, isReleasePromoting } from "./preview-model";

export type OverviewStatusFilter = "all" | "attention" | "active" | "completed" | "canceled";
export type OverviewWorkspaceScope = "all" | "live" | "archived";
export type OverviewSortBy = "updated" | "created" | "status";
export type OverviewGroupBy = "status" | "project" | "none";
export type OverviewDensity = "compact" | "comfortable";

export type OverviewFilterState = {
  query: string;
  status: OverviewStatusFilter;
  workspaceScope: OverviewWorkspaceScope;
  project: string | null;
  sortBy: OverviewSortBy;
  groupBy: OverviewGroupBy;
  density: OverviewDensity;
};

export const DEFAULT_OVERVIEW_FILTER: OverviewFilterState = {
  query: "",
  status: "all",
  workspaceScope: "all",
  project: null,
  sortBy: "updated",
  groupBy: "status",
  density: "compact",
};

export type OverviewCounts = {
  total: number;
  attention: number;
  active: number;
  completed: number;
  canceled: number;
  archived: number;
  live: number;
  deletable: number;
  projects: { name: string; count: number; attention: number }[];
};

export type OverviewGroup = {
  key: string;
  title: string;
  tone: FactoryTone;
  defaultCollapsed: boolean;
  runs: FactoryRun[];
};

type OverviewRunStatus = Exclude<OverviewStatusFilter, "all">;

const STATUS_GROUPS = {
  attention: { title: FACTORY_COPY.pending, tone: "warning", priority: 0 },
  active: { title: FACTORY_COPY.running, tone: "info", priority: 1 },
  completed: { title: FACTORY_COPY.done, tone: "success", priority: 2 },
  canceled: { title: "已终止", tone: "muted", priority: 3 },
} satisfies Record<OverviewRunStatus, { title: string; tone: FactoryTone; priority: number }>;

function overviewRunStatus(run: FactoryRun): OverviewRunStatus {
  if (needsUserAttention(run)) return "attention";
  if (isActiveRun(run)) return "active";
  return run.status === "completed" ? "completed" : "canceled";
}

export function isDeletableRun(run: Pick<FactoryRun, "status">): boolean {
  return run.status === "completed" || run.status === "canceled";
}

export function deletableRunIds(runs: readonly FactoryRun[]): string[] {
  return runs.filter(isDeletableRun).map(run => run.id);
}

export function toggleSelectedRunId(selected: readonly string[], runId: string): string[] {
  return selected.includes(runId) ? selected.filter(id => id !== runId) : [...selected, runId];
}

export function hasActiveOverviewFilters(filter: OverviewFilterState): boolean {
  return Boolean(filter.query.trim()) || filter.status !== "all" ||
    filter.workspaceScope !== "all" || filter.project !== null;
}

export function summarizeOverviewCounts(
  runs: readonly FactoryRun[], activeWorkspaceIds: ReadonlySet<string>, hostOnline: boolean,
): OverviewCounts {
  const counts: OverviewCounts = {
    total: runs.length, attention: 0, active: 0, completed: 0, canceled: 0,
    archived: 0, live: 0, deletable: 0, projects: [],
  };
  const projects = new Map<string, OverviewCounts["projects"][number]>();

  for (const run of runs) {
    const attention = needsUserAttention(run);
    if (attention) counts.attention++;
    else if (isActiveRun(run)) counts.active++;
    if (run.status === "completed") counts.completed++;
    if (run.status === "canceled") counts.canceled++;
    if (isDeletableRun(run)) counts.deletable++;
    if (isRunWorkspaceArchived(run.workspaceId, activeWorkspaceIds, hostOnline)) counts.archived++;
    else counts.live++;

    const name = run.projectName.trim();
    if (name) {
      const project = projects.get(name) ?? { name, count: 0, attention: 0 };
      project.count++;
      if (attention) project.attention++;
      projects.set(name, project);
    }
  }

  counts.projects = [...projects.values()].sort((left, right) =>
    right.attention - left.attention || right.count - left.count || left.name.localeCompare(right.name),
  );
  return counts;
}

function matchesQuery(run: FactoryRun, words: readonly string[]): boolean {
  const fields = [
    runTitle(run), run.title, run.factoryName, run.requirement, run.projectName, run.workspaceName,
    run.id, run.projectId, run.deliveryReport, ...run.acceptanceCriteria,
    ...run.stages.flatMap(item => [...item.artifacts.changedFiles, item.artifacts.commitSha]),
    run.prUrl, run.issueNumber ? `#${run.issueNumber}` : "",
    stageTitle(run, run.currentStageId), FACTORY_ROLE_LABELS[run.currentRole],
  ].map(value => value?.toLowerCase() ?? "");
  return words.every(word => fields.some(field => field.includes(word)));
}

function matchesStatus(run: FactoryRun, status: OverviewStatusFilter): boolean {
  switch (status) {
    case "attention": return needsUserAttention(run);
    case "active": return !needsUserAttention(run) && isActiveRun(run);
    case "completed":
    case "canceled": return run.status === status;
    case "all": return true;
  }
}

export function filterAndSortOverviewRuns(
  runs: readonly FactoryRun[], filter: OverviewFilterState,
  activeWorkspaceIds: ReadonlySet<string>, hostOnline: boolean,
): FactoryRun[] {
  const query = filter.query.trim().toLowerCase();
  const words = query ? query.split(/\s+/) : [];
  const project = filter.project ? filter.project.trim() : null;
  const matches = runs.filter(run => {
    if (project !== null && run.projectName.trim() !== project) return false;
    if (!matchesStatus(run, filter.status)) return false;
    if (filter.workspaceScope !== "all") {
      const archived = isRunWorkspaceArchived(run.workspaceId, activeWorkspaceIds, hostOnline);
      if (archived !== (filter.workspaceScope === "archived")) return false;
    }
    return !words.length || matchesQuery(run, words);
  });

  if (filter.sortBy === "created") {
    return matches.sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt) ||
      newestRunsFirst(left, right));
  }
  if (filter.sortBy === "status") {
    return matches.sort((left, right) =>
      STATUS_GROUPS[overviewRunStatus(left)].priority - STATUS_GROUPS[overviewRunStatus(right)].priority ||
      newestRunsFirst(left, right));
  }
  return matches.sort(newestRunsFirst);
}

function groupByStatus(runs: readonly FactoryRun[]): OverviewGroup[] {
  const groups: Record<OverviewRunStatus, FactoryRun[]> = {
    attention: [], active: [], completed: [], canceled: [],
  };
  for (const run of runs) groups[overviewRunStatus(run)].push(run);

  const hasOpenWork = groups.attention.length > 0 || groups.active.length > 0;
  return (Object.keys(groups) as OverviewRunStatus[]).filter(key => groups[key].length > 0).map(key => ({
    key,
    title: STATUS_GROUPS[key].title,
    tone: STATUS_GROUPS[key].tone,
    defaultCollapsed: hasOpenWork && (key === "completed" || key === "canceled"),
    runs: groups[key],
  }));
}

function groupByProject(runs: readonly FactoryRun[]): OverviewGroup[] {
  const projects = new Map<string, { runs: FactoryRun[]; attention: number; latestUpdate: number }>();
  for (const run of runs) {
    const name = run.projectName.trim() || "未分类项目";
    const project = projects.get(name) ?? { runs: [], attention: 0, latestUpdate: -Infinity };
    project.runs.push(run);
    if (needsUserAttention(run)) project.attention++;
    const updatedAt = Date.parse(run.updatedAt);
    if (updatedAt > project.latestUpdate) project.latestUpdate = updatedAt;
    projects.set(name, project);
  }

  return [...projects.entries()]
    .sort(([, left], [, right]) => right.attention - left.attention || right.latestUpdate - left.latestUpdate)
    .map(([name, project]) => ({
      key: name, title: name, tone: project.attention ? "warning" : "muted",
      defaultCollapsed: false, runs: project.runs,
    }));
}

export function groupOverviewRuns(runs: readonly FactoryRun[], groupBy: OverviewGroupBy): OverviewGroup[] {
  if (groupBy === "status") return groupByStatus(runs);
  if (groupBy === "project") return groupByProject(runs);
  return runs.length ? [{ key: "all", title: FACTORY_COPY.all, tone: "muted", defaultCollapsed: false, runs: [...runs] }] : [];
}

export function formatOverviewSubtitle(run: FactoryRun): string {
  return formatDetailSubtitle(run);
}

export function cleanProjectLabel(run: Pick<FactoryRun, "projectName" | "workspaceName">): string {
  return run.projectName.trim() || run.workspaceName.trim();
}

export function formatCompactTime(iso: string, nowMs = Date.now()): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed) || !Number.isFinite(nowMs)) return "";
  const diffSeconds = Math.floor((nowMs - parsed) / 1000);
  if (diffSeconds < 60) return "刚刚";
  const minutes = Math.floor(diffSeconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function attentionPriority(run: FactoryRun): number {
  const status = deriveRunStatus(run);
  if (status === "permission" || status === "waiting_gate") return 0;
  if (status === "failed") return 1;
  return 2;
}

export function attentionQueueRuns(runs: readonly FactoryRun[]): FactoryRun[] {
  return runs
    .filter(needsUserAttention)
    .sort((left, right) => attentionPriority(left) - attentionPriority(right) || newestRunsFirst(left, right));
}

export function activeRunningRuns(runs: readonly FactoryRun[]): FactoryRun[] {
  return runs
    .filter(run => !needsUserAttention(run) && isActiveRun(run))
    .sort(newestRunsFirst);
}

function isPriorityActiveRun(run: FactoryRun): boolean {
  return isPreviewReady(run) || isReleasePromoting(run);
}

export function workbenchActiveRuns(runs: readonly FactoryRun[]): FactoryRun[] {
  return runs
    .filter(run => !needsUserAttention(run) && isActiveRun(run))
    .sort((left, right) =>
      Number(isPriorityActiveRun(right)) - Number(isPriorityActiveRun(left)) ||
      newestRunsFirst(left, right),
    );
}

export function deletionSnapshot(runs: readonly FactoryRun[], ids: readonly string[], readOnly: boolean) {
  if (readOnly || !ids.length || new Set(ids).size !== ids.length) return null;
  const eligible = new Map(runs.filter(isDeletableRun).map(run => [run.id, run.revision]));
  if (!ids.every(id => eligible.has(id))) return null;
  return JSON.stringify([...ids].sort().map(id => [id, eligible.get(id)]));
}

export function managementQueue(runs: readonly FactoryRun[]) {
  return [...attentionQueueRuns(runs), ...activeRunningRuns(runs)];
}

export function managementGroups(runs: readonly FactoryRun[]) {
  const groups = new Map<string, { key: string; label: string; runs: FactoryRun[] }>();
  for (const run of runs) {
    const key = run.projectId ? "project:" + run.projectId : "workspace:" + run.workspaceId;
    const label = run.projectName + " · " + (run.projectId ?? "旧工作区 " + run.workspaceName + " · " + run.workspaceId);
    const group = groups.get(key) ?? { key, label, runs: [] as FactoryRun[] };
    group.runs.push(run);
    groups.set(key, group);
  }
  return [...groups.values()];
}

export function roleAssignment(snapshot: FactoryOverviewSnapshot, role: FactoryRole, run?: FactoryRun) {
  const entry = effectiveAppointment(snapshot.appointments ?? [], role, run);
  const profile = entry ? appointedProfile(entry, snapshot.profiles) ?? undefined :
    snapshot.profiles.find(item => item.id === snapshot.roleBindings[role]);
  const scope = entry?.scope === "run" ? "任务" : entry?.scope === "project" ? "项目" : entry ? "全厂" : "预设匹配";
  return { entry, profile, scope, vacant: !profile };
}

export function deliveryEvidence(run: FactoryRun) {
  const unique = (values: string[]) => [...new Set(values.map(v => v.trim()).filter(Boolean))];
  const files = unique(run.stages.flatMap(s => s.artifacts.changedFiles));
  const test = run.stages.find(s => s.id === "test");
  const checks = unique(test?.artifacts.verificationCommands ?? []);
  const skipped = run.skippedCoreStages.includes("test") || test?.status === "skipped";
  const gap = /豁免|未实测|未验证|未验收|未执行|无法验证|未通过|部分通过|未覆盖|未测试|待补验|未完成|未跑|未运行|尚未验收|未上机|未做实机|未进行实机|not tested|not verified|waiv(?:ed|er)/i;
  const caveats = unique([test?.summary ?? "", run.deliveryReport ?? ""].flatMap(text => text.split(/[。\n；]/)).filter(s => gap.test(s)));
  const warning = unresolvedWarning(run);
  const verified = !warning && !skipped && test?.status === "passed" && checks.length > 0 && !caveats.length;
  const verification = skipped ? "已跳过测试" : test?.status === "failed" || test?.status === "rework" ? "测试未通过" :
    test?.status !== "passed" ? "暂无通过结论" : !checks.length ? "缺少验证命令" : warning ?? (caveats.length ? "有验收例外待核对" : "测试通过并附命令");
  const conclusion = run.status === "canceled" ? "已取消 · 保留阶段成果" : run.status !== "completed" ? "尚未结案" :
    run.history.some(h => h.event === "local_complete") ? "本地结案" :
      run.history.some(h => h.event === "manual_complete") ? "人工核验结案" : "流程已完成";
  const returns = run.history.filter(h => ["rework", "changes_requested", "reject_rework"].includes(h.event));
  const historicalGaps = run.history.filter(h => ["blocked", "failed", "pass", "ready", "approve"].includes(h.event) && gap.test(h.detail));
  return { files, checks, verified, verification, conclusion, caveats, returns, historicalGaps };
}

export function manualReasons(runs: FactoryRun[]) {
  const labels: Record<string, string> = {
    test_scope: "超出测试授权范围", factory_stage: "超出岗位职责", local_proof: "本地文件或脚本未通过核验",
    test_policy_changed: "测试策略变化", proof_changed: "操作对象变化", checks_inactive: "执行资格失效",
    untrusted_workspace: "工作区身份未核实", risk: "风险需人工判断", unclear: "授权不明确",
    unsupported: "操作类型未覆盖", context: "上下文不足", timeout: "自动审核超时", limit: "触发审核限制",
  };
  const counts = new Map<string, number>();
  for (const run of runs) {
    for (const event of run.permissionEvents ?? []) {
      if (!event.manualAt) continue;
      const reason = event.reason && Object.hasOwn(labels, event.reason) ? labels[event.reason] : "其他或未知";
      counts.set(reason, (counts.get(reason) ?? 0) + 1);
    }
  }
  return [...counts].sort((a, b) => b[1] - a[1]).map(([reason, count]) => reason + " " + count + " 次").join(" · ");
}
