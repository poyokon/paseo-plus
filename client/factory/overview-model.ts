import { FACTORY_ROLE_LABELS, type FactoryRun } from "../../shared/factory";
import {
  FACTORY_COPY, deriveRunStatus, formatDetailSubtitle, isActiveRun, isRunWorkspaceArchived,
  needsUserAttention, newestRunsFirst, runTitle, stageTitle, type FactoryTone,
} from "./model";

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
    run.id, run.prUrl, run.issueNumber ? `#${run.issueNumber}` : "",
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

  const collapseCanceled = groups.canceled.length > 5 && (groups.attention.length > 0 || groups.active.length > 0);
  return (Object.keys(groups) as OverviewRunStatus[]).filter(key => groups[key].length > 0).map(key => ({
    key,
    title: STATUS_GROUPS[key].title,
    tone: STATUS_GROUPS[key].tone,
    defaultCollapsed: key === "canceled" && collapseCanceled,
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

export function deletionSnapshot(runs: readonly FactoryRun[], ids: readonly string[], readOnly: boolean) {
  if (readOnly || !ids.length || new Set(ids).size !== ids.length) return null;
  const eligible = new Map(runs.filter(isDeletableRun).map(run => [run.id, run.revision]));
  if (!ids.every(id => eligible.has(id))) return null;
  return JSON.stringify([...ids].sort().map(id => [id, eligible.get(id)]));
}
