import type {
  PluginAgentSnapshot,
  PluginProjectSnapshot,
  PluginWorkspaceSnapshot,
  WorkspaceIndicator,
} from "@getpaseo/plugin";
import { BOT_ID_METADATA_KEY, UPSTREAM_BOT_LABEL } from "../../shared/bots";
import {
  FACTORY_RUN_LABEL,
  isFactoryPermissionWaiting,
  FACTORY_SLOT_LABEL,
  FACTORY_SLOTS,
  FACTORY_WORKSPACE_OWNER_KEY,
  type FactoryRun,
  type FactorySnapshot,
} from "../../shared/factory";
import type { SidebarPendingSignal } from "../../shared/sidebar-pending";
import type { SidebarGroupingMode, SidebarViewSettings } from "../../shared/sidebar-view";
import {
  resolveBotProjectDisplayName,
  resolveWorkspaceBot,
  type BotProjectDisplayNameIndex,
  type BotWorkspaceLookup,
} from "../bots/model";
import { deliveryPresentation, isArchivedRun, isTerminalRun, newestCreatedRunsFirst, reviewReadyPresentation } from "../factory/model";
import type { FactoryConnectionState, FactoryHostFeed } from "../factory/store";

export const UNGROUPED_KEY = "prefix:__ungrouped__";
export const UNGROUPED_TITLE = "未分组";
export const ROOT_PATH_GROUP_KEY = "path:/";
export const ROOT_PATH_GROUP_TITLE = "/";
export const DEFAULT_RECENT_WORKSPACE_LIMIT = 10;
export const DEFAULT_VISIBLE_WORKSPACE_LABELS = 1;
export const RUNNING_INDICATOR_LABEL = "运行中";

export interface WorkspaceRowLabelsSummary {
  readonly visible: readonly string[];
  readonly overflowCount: number;
}

export type WorkspaceDiffStatInput = PluginWorkspaceSnapshot["diffStat"] | undefined;

export interface WorkspaceDiffStatDisplay {
  readonly additions: number;
  readonly deletions: number;
  readonly additionsLabel: string | null;
  readonly deletionsLabel: string | null;
  readonly accessibilityLabel: string;
}

export function formatWorkspaceDiffStat(
  diffStat: WorkspaceDiffStatInput,
): WorkspaceDiffStatDisplay | null {
  if (!diffStat) {
    return null;
  }
  const additions =
    Number.isFinite(diffStat.additions) && diffStat.additions > 0
      ? Math.floor(diffStat.additions)
      : 0;
  const deletions =
    Number.isFinite(diffStat.deletions) && diffStat.deletions > 0
      ? Math.floor(diffStat.deletions)
      : 0;
  if (additions === 0 && deletions === 0) {
    return null;
  }
  const additionsLabel = additions > 0 ? `+${additions}` : null;
  const deletionsLabel = deletions > 0 ? `-${deletions}` : null;
  const a11yParts: string[] = [];
  if (additions > 0) a11yParts.push(`新增 ${additions} 行`);
  if (deletions > 0) a11yParts.push(`删除 ${deletions} 行`);
  return {
    additions,
    deletions,
    additionsLabel,
    deletionsLabel,
    accessibilityLabel: `Git 变更：${a11yParts.join("，")}`,
  };
}

export function formatWorkspaceRowLabels(
  labels: readonly string[] | null | undefined,
  maxVisible = DEFAULT_VISIBLE_WORKSPACE_LABELS,
): WorkspaceRowLabelsSummary {
  if (!labels || labels.length === 0) {
    return { visible: [], overflowCount: 0 };
  }
  const limit = Math.max(0, Math.floor(maxVisible));
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of labels) {
    if (typeof raw !== "string") continue;
    const cleaned = raw.replace(/\s+/g, " ").trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(cleaned);
  }
  const visible = normalized.slice(0, limit);
  const overflowCount = Math.max(0, normalized.length - visible.length);
  return { visible, overflowCount };
}

export interface ProjectGroupInfo {
  readonly groupKey: string;
  readonly groupTitle: string;
  readonly folderSegments: readonly string[];
  readonly projectLabel: string;
  readonly isUngrouped: boolean;
  readonly parentPath: string | null;
}

export type ProjectSummaryInput = Pick<PluginProjectSnapshot, "displayName" | "rootPath">;

export type WorkspaceSearchInput = Pick<
  PluginWorkspaceSnapshot,
  | "title"
  | "name"
  | "branch"
  | "labels"
  | "projectDisplayName"
  | "projectRootPath"
  | "indicatorLabel"
> & {
  readonly indicator?: WorkspaceIndicator;
};

export type WorkspaceSortInput = Pick<
  PluginWorkspaceSnapshot,
  "pinnedAt" | "lastPromptAt" | "createdAt" | "title" | "name" | "indicator"
> & {
  readonly statusEnteredAt?: string | null;
};

export type WorkspaceFactoryOwnershipInput = {
  readonly ref: { readonly key: string };
  readonly metadata?: PluginWorkspaceSnapshot["metadata"] | null;
};

export type WorkspaceUnreadInput = Pick<
  PluginWorkspaceSnapshot,
  "indicator" | "background"
> &
  WorkspaceFactoryOwnershipInput;

export type AgentHierarchyInput = Pick<PluginAgentSnapshot, "parentAgentId" | "labels"> & {
  readonly parentAgent?: unknown;
};

export type AgentUnreadInput = Pick<
  PluginAgentSnapshot,
  "background" | "requiresAttention" | "status"
> &
  AgentHierarchyInput;

export type OrdinaryTopLevelAgentInput = Pick<
  PluginAgentSnapshot,
  "background" | "status"
> &
  AgentHierarchyInput;

export type AgentRunningInput = Pick<
  PluginAgentSnapshot,
  "background" | "status" | "attentionReason" | "labels"
>;

const INDICATOR_PRIORITY: Readonly<Record<WorkspaceIndicator, number>> = {
  failed: 0,
  needs_input: 1,
  attention: 2,
  running: 3,
  waiting: 4,
  done: 5,
};

const UNREAD_PRIORITY: Readonly<Record<WorkspaceIndicator, number>> = {
  needs_input: 0,
  failed: 1,
  attention: 2,
  running: 3,
  waiting: 4,
  done: 5,
};

const TEXT_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const TIMESTAMP_CACHE = new Map<string, number>();
const PROJECT_GROUP_CACHE = new Map<string, ProjectGroupInfo>();
const MAX_MODEL_CACHE_SIZE = 4_096;

export function compareText(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  return TEXT_COLLATOR.compare(left, right);
}

export function normalizePath(rawPath: string): string {
  const unified = rawPath.trim().replaceAll("\\", "/").replace(/\/+/g, "/");
  if (unified.length <= 1) {
    return unified;
  }
  return unified.endsWith("/") ? unified.slice(0, -1) : unified;
}

export function getParentDirectory(rawPath: string): string {
  const normalized = normalizePath(rawPath);
  if (!normalized || normalized === "/") {
    return "/";
  }
  const lastSlash = normalized.lastIndexOf("/");
  if (lastSlash <= 0) {
    return lastSlash === 0 ? "/" : normalized;
  }
  return normalized.slice(0, lastSlash);
}

export function parseProjectGroup(
  project: ProjectSummaryInput,
  mode: SidebarGroupingMode,
): ProjectGroupInfo {
  const cacheKey = `${mode === "path" ? "p" : "n"}\0${project.displayName}\0${project.rootPath}`;
  const cached = PROJECT_GROUP_CACHE.get(cacheKey);
  if (cached) {
    return cached;
  }

  const displayName = project.displayName.trim();
  let result: ProjectGroupInfo;

  if (mode === "path") {
    const parent = getParentDirectory(project.rootPath);
    if (!parent || parent === "/") {
      result = {
        groupKey: ROOT_PATH_GROUP_KEY,
        groupTitle: ROOT_PATH_GROUP_TITLE,
        folderSegments: [ROOT_PATH_GROUP_TITLE],
        projectLabel: displayName || project.rootPath,
        isUngrouped: false,
        parentPath: "/",
      };
    } else {
      result = {
        groupKey: `path:${parent}`,
        groupTitle: parent,
        folderSegments: [parent],
        projectLabel: displayName || project.rootPath,
        isUngrouped: false,
        parentPath: parent,
      };
    }
  } else {
    const rawSegments = displayName
      .split("/")
      .map((segment) => segment.trim())
      .filter((segment) => segment.length > 0);

    if (rawSegments.length >= 2) {
      const folderSegments = rawSegments.slice(0, -1);
      const leaf = rawSegments[rawSegments.length - 1];
      const normalizedPath = folderSegments.map((segment) => segment.toLowerCase()).join("/");
      result = {
        groupKey: `prefix:${normalizedPath}`,
        groupTitle: folderSegments.join("/"),
        folderSegments,
        projectLabel: leaf,
        isUngrouped: false,
        parentPath: null,
      };
    } else {
      result = {
        groupKey: UNGROUPED_KEY,
        groupTitle: UNGROUPED_TITLE,
        folderSegments: [],
        projectLabel: rawSegments[0] || displayName || project.rootPath,
        isUngrouped: true,
        parentPath: null,
      };
    }
  }

  if (PROJECT_GROUP_CACHE.size >= MAX_MODEL_CACHE_SIZE) {
    PROJECT_GROUP_CACHE.clear();
  }
  PROJECT_GROUP_CACHE.set(cacheKey, result);
  return result;
}

export function buildDisambiguatedPathLabels(
  parentPaths: readonly string[],
): ReadonlyMap<string, string> {
  const uniquePaths = Array.from(new Set(parentPaths.map((p) => normalizePath(p))));
  const segmentsByPath = new Map<string, readonly string[]>();
  const depthByPath = new Map<string, number>();

  for (const path of uniquePaths) {
    if (!path || path === "/") {
      segmentsByPath.set(path, []);
      depthByPath.set(path, 0);
      continue;
    }
    const parts = path.split("/").filter((segment) => segment.length > 0);
    segmentsByPath.set(path, parts);
    depthByPath.set(path, Math.min(1, parts.length));
  }

  const labelFor = (path: string, depth: number): string => {
    const parts = segmentsByPath.get(path) ?? [];
    if (parts.length === 0) {
      return "/";
    }
    return parts.slice(-depth).join("/");
  };

  let maxDepth = 1;
  for (const parts of segmentsByPath.values()) {
    if (parts.length > maxDepth) {
      maxDepth = parts.length;
    }
  }

  let resolved = false;
  let guard = 0;
  while (!resolved && guard < maxDepth) {
    guard += 1;
    const buckets = new Map<string, string[]>();
    for (const path of uniquePaths) {
      const label = labelFor(path, depthByPath.get(path) ?? 1);
      const list = buckets.get(label);
      if (list) {
        list.push(path);
      } else {
        buckets.set(label, [path]);
      }
    }

    let expandedAny = false;
    for (const colliding of buckets.values()) {
      if (colliding.length <= 1) {
        continue;
      }
      for (const path of colliding) {
        const parts = segmentsByPath.get(path) ?? [];
        const currentDepth = depthByPath.get(path) ?? 1;
        if (currentDepth < parts.length) {
          depthByPath.set(path, currentDepth + 1);
          expandedAny = true;
        }
      }
    }
    if (!expandedAny) {
      resolved = true;
    }
  }

  const result = new Map<string, string>();
  for (const path of uniquePaths) {
    result.set(path, labelFor(path, depthByPath.get(path) ?? 1));
  }
  return result;
}

export function tokenizeSearchQuery(query: string): readonly string[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) {
    return [];
  }
  return trimmed.split(/\s+/).filter((term) => term.length > 0);
}

export function matchesSearchTerms(
  fields: readonly (string | null | undefined)[],
  terms: readonly string[],
): boolean {
  if (terms.length === 0) {
    return true;
  }
  const haystack = fields
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .join(" ")
    .toLowerCase();
  if (!haystack) {
    return false;
  }
  return terms.every((term) => haystack.includes(term));
}

export function matchesProjectQuery(
  project: ProjectSummaryInput,
  mode: SidebarGroupingMode,
  terms: readonly string[],
): boolean {
  if (terms.length === 0) {
    return true;
  }
  const info = parseProjectGroup(project, mode);
  return matchesSearchTerms(
    [project.displayName, project.rootPath, info.groupTitle, info.projectLabel],
    terms,
  );
}

export function botWorkspaceSearchMeta<T extends WorkspaceSearchInput & {
  ref: { key: string };
  hostId: string;
  metadata?: Readonly<Record<string, unknown>> | null;
}>(
  ws: T,
  lookup: BotWorkspaceLookup,
  index: BotProjectDisplayNameIndex,
  botHostId: string | null,
): T {
  const bot = resolveWorkspaceBot(ws, lookup, botHostId);
  const displayName = resolveBotProjectDisplayName(
    { hostId: ws.hostId, displayName: ws.projectDisplayName ?? "", rootPath: ws.projectRootPath },
    index,
    botHostId,
  );
  if (!bot && displayName === ws.projectDisplayName) return ws;
  const names = [bot?.name, displayName !== ws.projectDisplayName ? displayName : null, ws.projectDisplayName];
  return { ...ws, projectDisplayName: names.filter(Boolean).join(" ") };
}

export const SECRET_INPUT_LABEL = "凭据待确认";

export function matchesWorkspaceQuery(
  workspace: WorkspaceSearchInput,
  terms: readonly string[],
  hasRunningAgent = false,
  pending?: SidebarPendingSignal,
): boolean {
  if (terms.length === 0) {
    return true;
  }
  const effectiveIndicator = resolveEffectiveWorkspaceIndicator(
    workspace.indicator ?? "done",
    hasRunningAgent,
  );
  const effectiveIndicatorLabel = resolveEffectiveWorkspaceIndicatorLabel(
    workspace.indicator ?? "done",
    workspace.indicatorLabel,
    hasRunningAgent,
  );
  return matchesSearchTerms(
    [
      workspace.title,
      workspace.name,
      workspace.branch,
      workspace.projectDisplayName,
      workspace.projectRootPath,
      effectiveIndicatorLabel,
      ...(hasRunningAgent && effectiveIndicator === "running"
        ? ["running", RUNNING_INDICATOR_LABEL]
        : []),
      ...(pending ? ["待处理", pendingLabel(pending)] : []),
      ...workspace.labels,
    ],
    terms,
  );
}

export function pendingLabel(signal: SidebarPendingSignal): string {
  return signal.kind === "decision" ? "待决策" : signal.label;
}

type FactoryPendingInput = Pick<FactoryRun,
  "id" | "workspaceId" | "originWorkspaceId" | "originAgentId" | "archivedAt" | "phase" | "status" | "createdAt" | "updatedAt"
> & Parameters<typeof reviewReadyPresentation>[0] & Parameters<typeof deliveryPresentation>[0];

type FactoryOrigin = Pick<FactoryPendingInput,
  "id" | "createdAt" | "workspaceId" | "originWorkspaceId" | "originAgentId" | "archivedAt" | "phase" | "status"
>;

function factoryOriginWorkspace(run: FactoryOrigin) {
  return run.originWorkspaceId?.trim() || run.workspaceId?.trim();
}

function latestFactoryConversationRuns<T extends FactoryOrigin>(runs: readonly T[]): T[] {
  const latest = new Map<string, T>();
  for (const run of runs) {
    if (isArchivedRun(run)) continue;
    const agent = run.originAgentId?.trim();
    const key = agent ? JSON.stringify([factoryOriginWorkspace(run), agent]) : run.id;
    const previous = latest.get(key);
    if (!previous || newestCreatedRunsFirst(run, previous) < 0) latest.set(key, run);
  }
  return [...latest.values()];
}

type FactorySignal = Extract<SidebarPendingSignal, { kind: "factory" }>;

function factoryPendingSignal(run: FactoryPendingInput): FactorySignal | undefined {
  switch (run.status) {
    case "running":
      return isFactoryPermissionWaiting(run) ? { kind: "factory", label: "需要授权" } : undefined;
    case "needs_input": return { kind: "factory", label: "待确认" };
    case "ready": {
      const delivery = deliveryPresentation(run);
      if (delivery?.active) return;
      const label = delivery ? "待核对交付"
        : ({ blocked: "待介入", "preview-failed": "预览失败", ready: "待验收" } as const)[reviewReadyPresentation(run).kind];
      return { kind: "factory", label };
    }
    case "interrupted":
    case "failed":
      return { kind: "factory", label: "待介入" };
  }
}

export function factoryPendingByWorkspace(runs: readonly FactoryPendingInput[]) {
  const result = new Map<string, FactorySignal>();
  for (const run of latestFactoryConversationRuns(runs).sort(newestCreatedRunsFirst)) {
    if (isTerminalRun(run)) continue;
    const workspaceId = factoryOriginWorkspace(run);
    if (!workspaceId || result.has(workspaceId)) continue;
    const signal = factoryPendingSignal(run);
    if (signal) result.set(workspaceId, signal);
  }
  return result;
}

export function isWorkspacePendingCandidate(
  workspace: WorkspaceUnreadInput,
  unreadAgents: ReadonlySet<string>,
  runningAgents: ReadonlySet<string>,
  factoryAgents: ReadonlySet<string>,
  ordinaryAgents: ReadonlySet<string>,
): boolean {
  return !workspace.background &&
    !isFactoryOnlyWorkspace(workspace, factoryAgents, ordinaryAgents) &&
    !isWorkspaceUnread(workspace, unreadAgents, factoryAgents) &&
    !isWorkspaceRunning(workspace, runningAgents, undefined, factoryAgents);
}

export function compareProjectsForMode(
  left: ProjectSummaryInput,
  right: ProjectSummaryInput,
  mode: SidebarGroupingMode,
): number {
  const leftInfo = parseProjectGroup(left, mode);
  const rightInfo = parseProjectGroup(right, mode);

  if (leftInfo.isUngrouped !== rightInfo.isUngrouped) {
    return leftInfo.isUngrouped ? 1 : -1;
  }
  const minSegLen = Math.min(leftInfo.folderSegments.length, rightInfo.folderSegments.length);
  for (let i = 0; i < minSegLen; i += 1) {
    const segCmp = compareText(leftInfo.folderSegments[i], rightInfo.folderSegments[i]);
    if (segCmp !== 0) {
      return segCmp;
    }
  }
  if (leftInfo.folderSegments.length !== rightInfo.folderSegments.length) {
    return leftInfo.folderSegments.length - rightInfo.folderSegments.length;
  }
  const labelCmp = compareText(leftInfo.projectLabel, rightInfo.projectLabel);
  if (labelCmp !== 0) {
    return labelCmp;
  }
  return compareText(left.rootPath, right.rootPath);
}

export function indicatorPriority(indicator: WorkspaceIndicator): number {
  return INDICATOR_PRIORITY[indicator] ?? 5;
}

export function pickHighestSeverityIndicator(
  indicators: readonly (WorkspaceIndicator | null | undefined)[],
): WorkspaceIndicator | null {
  let best: WorkspaceIndicator | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const indicator of indicators) {
    if (!indicator || indicator === "done") {
      continue;
    }
    const rank = indicatorPriority(indicator);
    if (rank < bestRank) {
      best = indicator;
      bestRank = rank;
    }
  }
  return best;
}

function parseTimestampMs(value: string | null | undefined): number {
  if (!value) {
    return -1;
  }
  const cached = TIMESTAMP_CACHE.get(value);
  if (cached !== undefined) {
    return cached;
  }
  const ms = Date.parse(value);
  const resolved = Number.isFinite(ms) ? ms : -1;
  if (TIMESTAMP_CACHE.size >= MAX_MODEL_CACHE_SIZE) {
    TIMESTAMP_CACHE.clear();
  }
  TIMESTAMP_CACHE.set(value, resolved);
  return resolved;
}

export function comparePinnedWorkspaces(
  left: WorkspaceSortInput,
  right: WorkspaceSortInput,
): number {
  const leftPinned = parseTimestampMs(left.pinnedAt);
  const rightPinned = parseTimestampMs(right.pinnedAt);
  if (leftPinned !== rightPinned) {
    return leftPinned - rightPinned;
  }
  return compareWorkspacesByActivity(left, right);
}

export function compareWorkspacesByActivity(
  left: WorkspaceSortInput,
  right: WorkspaceSortInput,
): number {
  const leftUrgent = indicatorPriority(left.indicator) < 4 ? indicatorPriority(left.indicator) : 4;
  const rightUrgent = indicatorPriority(right.indicator) < 4 ? indicatorPriority(right.indicator) : 4;
  if (leftUrgent !== rightUrgent) {
    return leftUrgent - rightUrgent;
  }
  const leftPrompt = parseTimestampMs(left.lastPromptAt);
  const rightPrompt = parseTimestampMs(right.lastPromptAt);
  if (leftPrompt !== rightPrompt) {
    return rightPrompt - leftPrompt;
  }
  const leftCreated = parseTimestampMs(left.createdAt);
  const rightCreated = parseTimestampMs(right.createdAt);
  if (leftCreated !== rightCreated) {
    return rightCreated - leftCreated;
  }
  return compareText(left.title ?? left.name, right.title ?? right.name);
}

export function isDelegatedSubagent(agent: AgentHierarchyInput): boolean {
  return (
    Boolean(agent.parentAgentId?.trim()) ||
    agent.parentAgent != null ||
    Boolean(agent.labels?.["paseo.parent-agent-id"]) ||
    Boolean(agent.labels?.["paseo-team-manager.role"])
  );
}

export function isAgentUnread(agent: AgentUnreadInput): boolean {
  if (agent.background || !agent.requiresAttention || isFactoryRunAgent(agent.labels)) {
    return false;
  }
  if (agent.status === "closed") {
    return false;
  }
  return !isDelegatedSubagent(agent);
}

export function isWorkspaceUnread(
  workspace: WorkspaceUnreadInput,
  unreadAgentWorkspaceKeys?: ReadonlySet<string>,
  factoryAgentWorkspaceKeys?: ReadonlySet<string>,
): boolean {
  if (workspace.background) {
    return false;
  }
  if (unreadAgentWorkspaceKeys?.has(workspace.ref.key)) {
    return true;
  }
  if (
    factoryAgentWorkspaceKeys?.has(workspace.ref.key) ||
    isFactoryOwnedWorkspace(workspace.metadata)
  ) {
    return false;
  }
  return (
    workspace.indicator === "needs_input" ||
    workspace.indicator === "failed" ||
    workspace.indicator === "attention"
  );
}

export function compareUnreadWorkspaces(
  left: WorkspaceSortInput,
  right: WorkspaceSortInput,
): number {
  const leftRank = UNREAD_PRIORITY[left.indicator] ?? 5;
  const rightRank = UNREAD_PRIORITY[right.indicator] ?? 5;
  if (leftRank !== rightRank) {
    return leftRank - rightRank;
  }
  const leftEntered = parseTimestampMs(left.statusEnteredAt);
  const rightEntered = parseTimestampMs(right.statusEnteredAt);
  if (leftEntered !== rightEntered) {
    return rightEntered - leftEntered;
  }
  return compareWorkspacesByActivity(left, right);
}

export function isFactoryOwnedWorkspace(
  metadata: PluginWorkspaceSnapshot["metadata"] | null | undefined,
): boolean {
  if (!metadata || !Object.hasOwn(metadata, FACTORY_WORKSPACE_OWNER_KEY)) {
    return false;
  }
  const owner = metadata[FACTORY_WORKSPACE_OWNER_KEY];
  return typeof owner === "string" && owner.trim().length > 0;
}

export function isFactoryRunAgent(
  labels: Readonly<Record<string, string>> | null | undefined,
): boolean {
  const runId = labels?.[FACTORY_RUN_LABEL];
  const legacyRunId = labels?.["paseo-plus.factory-v2-run"];
  return (
    (typeof runId === "string" && runId.trim().length > 0) ||
    (typeof legacyRunId === "string" && legacyRunId.trim().length > 0) ||
    FACTORY_SLOTS.some(
      (slot) =>
        slot === labels?.[FACTORY_SLOT_LABEL] || slot === labels?.["paseo-plus.factory-v2-slot"],
    )
  );
}

export function isOpenFactoryRunAgent(
  agent: Pick<PluginAgentSnapshot, "status" | "labels">,
): boolean {
  return agent.status !== "closed" && isFactoryRunAgent(agent.labels);
}

export function isOpenOrdinaryTopLevelAgent(agent: OrdinaryTopLevelAgentInput): boolean {
  return (
    !agent.background &&
    agent.status !== "closed" &&
    !isFactoryRunAgent(agent.labels) &&
    !isDelegatedSubagent(agent)
  );
}

export function isFactoryOnlyWorkspace(
  workspace: WorkspaceFactoryOwnershipInput,
  factoryAgentWorkspaceKeys?: ReadonlySet<string>,
  ordinaryAgentWorkspaceKeys?: ReadonlySet<string>,
): boolean {
  const isFactoryScoped =
    (factoryAgentWorkspaceKeys?.has(workspace.ref.key) ?? false) ||
    isFactoryOwnedWorkspace(workspace.metadata);
  if (!isFactoryScoped) {
    return false;
  }
  return !(ordinaryAgentWorkspaceKeys?.has(workspace.ref.key) ?? false);
}

export function isAgentRunningForSidebar(agent: AgentRunningInput): boolean {
  if (agent.background && !isFactoryRunAgent(agent.labels)) {
    return false;
  }
  if (agent.status !== "running" && agent.status !== "initializing") {
    return false;
  }
  return agent.attentionReason !== "permission";
}

export function isOrdinaryAgentRunningForSidebar(agent: AgentRunningInput): boolean {
  return !isFactoryRunAgent(agent.labels) && isAgentRunningForSidebar(agent);
}

export function isFactoryAgentRunningForSidebar(agent: AgentRunningInput): boolean {
  return isFactoryRunAgent(agent.labels) && isAgentRunningForSidebar(agent);
}

function addFactoryWorkers(keys: Set<string>, hostId: string, run: FactoryRun) {
  if (run.status !== "running") return;
  for (const id of [run.workspaceId, ...run.repos.map(repo => repo.workspaceId)]) {
    if (id && id !== run.originWorkspaceId) keys.add(JSON.stringify([hostId, id]));
  }
}

export function factoryStoreRunningWorkspaceKeys(
  snapshot: Pick<FactorySnapshot, "hostId" | "runs"> | null,
  connected: boolean,
): Set<string> {
  const keys = new Set<string>();
  if (!connected || !snapshot?.hostId) return keys;
  const { hostId } = snapshot;
  for (const run of latestFactoryConversationRuns(snapshot.runs)) {
    if (!isTerminalRun(run)) addFactoryWorkers(keys, hostId, run);
  }
  return keys;
}

export function isFactoryRunningWorkspace(
  workspaceKey: string,
  factoryRunningAgentWorkspaceKeys: ReadonlySet<string>,
  ordinaryRunningAgentWorkspaceKeys: ReadonlySet<string>,
): boolean {
  return (
    factoryRunningAgentWorkspaceKeys.has(workspaceKey) &&
    !ordinaryRunningAgentWorkspaceKeys.has(workspaceKey)
  );
}

type FactorySidebarSnapshot<T extends FactoryOrigin> = {
  readonly hostId?: string | null;
  readonly runs: readonly T[];
};

function factorySidebarHost(
  snapshot: FactorySidebarSnapshot<FactoryOrigin> | null,
  connectionState: FactoryConnectionState,
  error: string | null,
  hosts: readonly { readonly serverId: string }[],
) {
  if (!snapshot || connectionState !== "connected" || error !== null) return null;
  return snapshot.hostId === undefined && hosts.length === 1 ? hosts[0]?.serverId : snapshot.hostId;
}

export function buildFactoryPendingWorkspaceSignals(
  snapshot: FactorySidebarSnapshot<FactoryPendingInput> | null,
  connectionState: FactoryConnectionState,
  error: string | null,
  hosts: readonly { readonly serverId: string }[],
) {
  const hostId = factorySidebarHost(snapshot, connectionState, error, hosts);
  const result = new Map<string, Extract<SidebarPendingSignal, { kind: "factory" }>>();
  if (!hostId || !snapshot) return result;
  for (const [workspaceId, signal] of factoryPendingByWorkspace(snapshot.runs)) {
    result.set(JSON.stringify([hostId, workspaceId]), signal);
  }
  return result;
}

export function buildFactoryTaskWorkspaceKeys(
  snapshot: FactorySidebarSnapshot<FactoryOrigin> | null,
  connectionState: FactoryConnectionState,
  error: string | null,
  hosts: readonly { readonly serverId: string }[],
): ReadonlySet<string> {
  const keys = new Set<string>();
  const hostId = factorySidebarHost(snapshot, connectionState, error, hosts);
  if (!hostId || !snapshot) return keys;

  for (const run of latestFactoryConversationRuns(snapshot.runs)) {
    const workspaceId = run.originWorkspaceId?.trim();
    if (workspaceId && run.originAgentId?.trim() && !isTerminalRun(run) && !isArchivedRun(run)) {
      keys.add(JSON.stringify([hostId, workspaceId]));
    }
  }
  return keys;
}

export function buildFactoryActivity(
  feeds: ReadonlyMap<string, FactoryHostFeed>,
  hosts: readonly { serverId: string; status: HostConnectionStatus }[],
  hostFilter?: readonly string[],
  local?: FactoryHostFeed,
  conversations?: ReadonlyMap<string, { chat: { workspaceId: string } }>,
) {
  const taskKeys = new Set<string>();
  const runningKeys = new Set<string>();
  const pending = new Map<string, FactorySignal>();
  const agentTasks = new Set<string>();
  const upstreamWorkspaces = new Set<string>();
  const agentPending = new Map<string, FactorySignal>();
  for (const { serverId, status } of hosts) {
    if (status !== "online" || (hostFilter && !hostFilter.includes(serverId))) continue;
    const feed = feeds.get(serverId) ??
      (hosts.length === 1 && local?.snapshot?.hostId === undefined ? local : undefined);
    if (!feed?.snapshot || factorySidebarHost(feed.snapshot, feed.connectionState, feed.error, hosts) !== serverId) continue;
    for (const run of latestFactoryConversationRuns(feed.snapshot.runs).sort(newestCreatedRunsFirst)) {
      if (isTerminalRun(run)) continue;
      addFactoryWorkers(runningKeys, serverId, run);
      const workspaceId = factoryOriginWorkspace(run);
      if (!workspaceId) continue;
      const key = JSON.stringify([serverId, workspaceId]);
      const signal = factoryPendingSignal(run);
      const agentId = run.originAgentId?.trim();
      if (run.originWorkspaceId?.trim() && agentId) {
        const agentKey = JSON.stringify([serverId, workspaceId, agentId]);
        agentTasks.add(agentKey);
        if (signal) agentPending.set(agentKey, signal);
        if (conversations?.get(JSON.stringify([serverId, agentId]))?.chat.workspaceId === workspaceId) {
          upstreamWorkspaces.add(key);
          continue;
        }
        taskKeys.add(key);
      }
      if (signal && !pending.has(key)) pending.set(key, signal);
    }
  }
  return { taskKeys, runningKeys, pending, agentTasks, agentPending, upstreamWorkspaces };
}

export function isWorkspaceFactoryTask(
  workspace: Pick<WorkspaceUnreadInput, "background" | "ref">,
  factoryTaskWorkspaceKeys: ReadonlySet<string>,
  unreadWorkspaceKeys: ReadonlySet<string>,
  standardRunningWorkspaceKeys: ReadonlySet<string>,
  pendingWorkspaceKeys?: ReadonlySet<string>,
): boolean {
  const { key } = workspace.ref;
  return !workspace.background && factoryTaskWorkspaceKeys.has(key) &&
    !unreadWorkspaceKeys.has(key) && !standardRunningWorkspaceKeys.has(key) &&
    !(pendingWorkspaceKeys?.has(key) ?? false);
}

export interface PartitionedRunningWorkspaces<WorkspaceRefT extends { readonly key: string }> {
  readonly standard: readonly WorkspaceRefT[];
  readonly factory: readonly WorkspaceRefT[];
}

export function partitionRunningWorkspaces<WorkspaceRefT extends { readonly key: string }>(
  runningWorkspaces: readonly WorkspaceRefT[],
  factoryRunningAgentWorkspaceKeys: ReadonlySet<string>,
  ordinaryRunningAgentWorkspaceKeys: ReadonlySet<string>,
): PartitionedRunningWorkspaces<WorkspaceRefT> {
  const standard: WorkspaceRefT[] = [];
  const factory: WorkspaceRefT[] = [];
  for (const workspace of runningWorkspaces) {
    if (
      isFactoryRunningWorkspace(
        workspace.key,
        factoryRunningAgentWorkspaceKeys,
        ordinaryRunningAgentWorkspaceKeys,
      )
    ) {
      factory.push(workspace);
    } else {
      standard.push(workspace);
    }
  }
  return { standard, factory };
}

export function resolveEffectiveWorkspaceIndicator(
  indicator: WorkspaceIndicator,
  hasRunningAgent: boolean,
): WorkspaceIndicator {
  if (hasRunningAgent && indicator === "done") {
    return "running";
  }
  return indicator;
}

export function resolveEffectiveWorkspaceIndicatorLabel(
  indicator: WorkspaceIndicator,
  indicatorLabel: string | null | undefined,
  hasRunningAgent: boolean,
): string | null {
  if (hasRunningAgent && indicator === "done") {
    return RUNNING_INDICATOR_LABEL;
  }
  const trimmed = indicatorLabel?.trim();
  if (trimmed) {
    return trimmed;
  }
  if (indicator === "running") {
    return RUNNING_INDICATOR_LABEL;
  }
  return null;
}

export function isWorkspaceRunning(
  workspace: WorkspaceUnreadInput,
  runningAgentWorkspaceKeys?: ReadonlySet<string>,
  excludedWorkspaceKeys?: ReadonlySet<string>,
  factoryAgentWorkspaceKeys?: ReadonlySet<string>,
): boolean {
  if (workspace.background) {
    return false;
  }
  if (excludedWorkspaceKeys?.has(workspace.ref.key)) {
    return false;
  }
  if (workspace.indicator === "running" && !factoryAgentWorkspaceKeys?.has(workspace.ref.key)) {
    return true;
  }
  return runningAgentWorkspaceKeys?.has(workspace.ref.key) ?? false;
}

export function compareRunningWorkspaces(
  left: WorkspaceSortInput,
  right: WorkspaceSortInput,
): number {
  const leftEntered = parseTimestampMs(left.statusEnteredAt);
  const rightEntered = parseTimestampMs(right.statusEnteredAt);
  if (leftEntered !== rightEntered) {
    return rightEntered - leftEntered;
  }
  const leftPrompt = parseTimestampMs(left.lastPromptAt);
  const rightPrompt = parseTimestampMs(right.lastPromptAt);
  if (leftPrompt !== rightPrompt) {
    return rightPrompt - leftPrompt;
  }
  const leftCreated = parseTimestampMs(left.createdAt);
  const rightCreated = parseTimestampMs(right.createdAt);
  if (leftCreated !== rightCreated) {
    return rightCreated - leftCreated;
  }
  return compareText(left.title ?? left.name, right.title ?? right.name);
}

export function isWorkspaceRecentCandidate(
  workspace: Pick<PluginWorkspaceSnapshot, "background"> & {
    readonly ref: { readonly key: string };
  },
  excludedWorkspaceKeys?: ReadonlySet<string>,
): boolean {
  if (workspace.background) {
    return false;
  }
  return !(excludedWorkspaceKeys?.has(workspace.ref.key) ?? false);
}

export function getWorkspaceRecentTimestampMs(workspace: WorkspaceSortInput): number {
  return Math.max(
    parseTimestampMs(workspace.lastPromptAt),
    parseTimestampMs(workspace.statusEnteredAt),
    parseTimestampMs(workspace.createdAt),
  );
}

export function compareRecentWorkspaces(
  left: WorkspaceSortInput,
  right: WorkspaceSortInput,
): number {
  const leftRecent = getWorkspaceRecentTimestampMs(left);
  const rightRecent = getWorkspaceRecentTimestampMs(right);
  if (leftRecent !== rightRecent) {
    return rightRecent - leftRecent;
  }
  const leftPrompt = parseTimestampMs(left.lastPromptAt);
  const rightPrompt = parseTimestampMs(right.lastPromptAt);
  if (leftPrompt !== rightPrompt) {
    return rightPrompt - leftPrompt;
  }
  const leftEntered = parseTimestampMs(left.statusEnteredAt);
  const rightEntered = parseTimestampMs(right.statusEnteredAt);
  if (leftEntered !== rightEntered) {
    return rightEntered - leftEntered;
  }
  const leftCreated = parseTimestampMs(left.createdAt);
  const rightCreated = parseTimestampMs(right.createdAt);
  if (leftCreated !== rightCreated) {
    return rightCreated - leftCreated;
  }
  return compareText(left.title ?? left.name, right.title ?? right.name);
}

export function compareByIndicatorSeverity(
  left: Pick<PluginWorkspaceSnapshot, "indicator">,
  right: Pick<PluginWorkspaceSnapshot, "indicator">,
): number {
  return indicatorPriority(left.indicator) - indicatorPriority(right.indicator);
}

export function toggleCollapsedKey(list: readonly string[], key: string): string[] {
  if (list.includes(key)) {
    return list.filter((item) => item !== key);
  }
  return [...list, key];
}

export function setAllGroupsCollapsed(
  current: SidebarViewSettings,
  groupKeys: readonly string[],
  collapse: boolean,
): SidebarViewSettings {
  if (collapse) {
    const merged = Array.from(new Set([...current.collapsedGroups, ...groupKeys]));
    return { ...current, collapsedGroups: merged };
  }
  const removeSet = new Set(groupKeys);
  return {
    ...current,
    collapsedGroups: current.collapsedGroups.filter((key) => !removeSet.has(key)),
  };
}

export function isWorkspaceIndicator(value: string | null | undefined): value is WorkspaceIndicator {
  return (
    value === "failed" ||
    value === "needs_input" ||
    value === "attention" ||
    value === "running" ||
    value === "done"
  );
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function areSidebarSettingsEqual(
  left: SidebarViewSettings,
  right: SidebarViewSettings,
): boolean {
  return (
    left.groupingMode === right.groupingMode &&
    left.hideEmptyProjects === right.hideEmptyProjects &&
    left.emptySectionExpanded === right.emptySectionExpanded &&
    left.unreadSectionCollapsed === right.unreadSectionCollapsed &&
    left.pendingSectionCollapsed === right.pendingSectionCollapsed &&
    left.botsSectionCollapsed === right.botsSectionCollapsed &&
    left.runningSectionCollapsed === right.runningSectionCollapsed &&
    left.factoryTaskSectionCollapsed === right.factoryTaskSectionCollapsed &&
    left.factoryRunningSectionCollapsed === right.factoryRunningSectionCollapsed &&
    left.recentSectionCollapsed === right.recentSectionCollapsed &&
    left.showDiffStat === right.showDiffStat &&
    left.hideBotThreads === right.hideBotThreads &&
    sameStringArray(left.collapsedGroups, right.collapsedGroups) &&
    sameStringArray(left.collapsedProjects, right.collapsedProjects)
  );
}

export interface PinOverrideLike {
  readonly pinned: boolean;
  readonly pinnedAt: string | null;
}

export function resolveEffectivePinnedAt(
  workspaceKey: string,
  serverPinnedAt: string | null,
  pinOverrides?: ReadonlyMap<string, PinOverrideLike>,
): string | null {
  const override = pinOverrides?.get(workspaceKey);
  if (!override) {
    return serverPinnedAt;
  }
  return override.pinned ? (override.pinnedAt ?? serverPinnedAt ?? "optimistic") : null;
}

export function isEffectivelyPinned(
  workspaceKey: string,
  serverPinnedAt: string | null,
  pinOverrides?: ReadonlyMap<string, PinOverrideLike>,
): boolean {
  return resolveEffectivePinnedAt(workspaceKey, serverPinnedAt, pinOverrides) !== null;
}

export type HostConnectionStatus = "idle" | "connecting" | "online" | "offline" | "error";

export type SidebarEmptyStateKind =
  | "ready"
  | "connecting"
  | "offline"
  | "no-search-matches"
  | "no-projects"
  | "all-projects-idle";

export function classifySidebarEmptyState(input: {
  readonly hosts: readonly { readonly status: HostConnectionStatus }[];
  readonly unreadCount: number;
  readonly pendingCount: number;
  readonly runningCount: number;
  readonly factoryTaskCount: number;
  readonly recentCount: number;
  readonly pinnedCount: number;
  readonly mainGroupCount: number;
  readonly emptyProjectCount: number;
  readonly isSearching: boolean;
}): SidebarEmptyStateKind {
  const {
    hosts,
    unreadCount,
    pendingCount,
    runningCount,
    factoryTaskCount,
    recentCount,
    pinnedCount,
    mainGroupCount,
    emptyProjectCount,
    isSearching,
  } = input;

  const hasVisibleItems =
    unreadCount > 0 ||
    pendingCount > 0 ||
    runningCount > 0 ||
    factoryTaskCount > 0 ||
    recentCount > 0 ||
    pinnedCount > 0 ||
    mainGroupCount > 0;
  if (hasVisibleItems) {
    return "ready";
  }

  if (isSearching) {
    return "no-search-matches";
  }

  if (hosts.length > 0) {
    const anyOnline = hosts.some((host) => host.status === "online");
    const anyConnecting = hosts.some(
      (host) => host.status === "connecting" || host.status === "idle",
    );
    if (!anyOnline && anyConnecting) {
      return "connecting";
    }
    if (!anyOnline) {
      return "offline";
    }
  }

  if (emptyProjectCount > 0) {
    return "all-projects-idle";
  }

  return "no-projects";
}

export interface ProjectGroupBucket<ProjectRefT extends { readonly key: string }> {
  readonly key: string;
  readonly title: string | null;
  readonly items: readonly ProjectRefT[];
}

export interface SidebarProjectEntry<
  ProjectRefT extends { readonly key: string },
  WorkspaceRefT extends { readonly key: string },
> {
  readonly ref: ProjectRefT;
  readonly workspaces: readonly WorkspaceRefT[];
  readonly totalUnpinnedCount: number;
  readonly pinnedCount: number;
  readonly isEmpty: boolean;
  readonly indicator: WorkspaceIndicator | null;
  readonly containsActive: boolean;
}

export interface SidebarGroupEntry<
  ProjectRefT extends { readonly key: string },
  WorkspaceRefT extends { readonly key: string },
> {
  readonly key: string;
  readonly title: string;
  readonly fullPath: string;
  readonly subtitle: string | null;
  readonly depth: number;
  readonly subfolders: readonly SidebarGroupEntry<ProjectRefT, WorkspaceRefT>[];
  readonly projects: readonly SidebarProjectEntry<ProjectRefT, WorkspaceRefT>[];
  readonly workspaceCount: number;
  readonly projectCount: number;
  readonly indicator: WorkspaceIndicator | null;
  readonly containsActive: boolean;
}

export interface SidebarViewProjection<
  ProjectRefT extends { readonly key: string },
  WorkspaceRefT extends { readonly key: string },
> {
  readonly mainGroups: readonly SidebarGroupEntry<ProjectRefT, WorkspaceRefT>[];
  readonly emptyGroups: readonly SidebarGroupEntry<ProjectRefT, WorkspaceRefT>[];
  readonly emptyProjectCount: number;
  readonly totalVisibleWorkspaces: number;
  readonly isSearching: boolean;
}

export function collectFolderKeys<
  ProjectRefT extends { readonly key: string },
  WorkspaceRefT extends { readonly key: string },
>(folders: readonly SidebarGroupEntry<ProjectRefT, WorkspaceRefT>[]): string[] {
  const keys: string[] = [];
  const visit = (nodes: readonly SidebarGroupEntry<ProjectRefT, WorkspaceRefT>[]) => {
    for (const node of nodes) {
      keys.push(node.key);
      if (node.subfolders.length > 0) {
        visit(node.subfolders);
      }
    }
  };
  visit(folders);
  return keys;
}

interface MutableFolderNode<
  ProjectRefT extends { readonly key: string },
  WorkspaceRefT extends { readonly key: string },
> {
  readonly key: string;
  readonly title: string;
  readonly fullPath: string;
  readonly subtitle: string | null;
  readonly depth: number;
  readonly children: Map<string, MutableFolderNode<ProjectRefT, WorkspaceRefT>>;
  readonly projects: SidebarProjectEntry<ProjectRefT, WorkspaceRefT>[];
}

function insertFolderProjects<
  ProjectRefT extends { readonly key: string },
  WorkspaceRefT extends { readonly key: string },
>(
  roots: Map<string, MutableFolderNode<ProjectRefT, WorkspaceRefT>>,
  input: {
    readonly groupingMode: SidebarGroupingMode;
    readonly groupKey: string;
    readonly rawTitle: string;
    readonly displayTitle: string;
    readonly subtitle: string | null;
    readonly projects: readonly SidebarProjectEntry<ProjectRefT, WorkspaceRefT>[];
  },
) {
  const { groupingMode, groupKey, rawTitle, displayTitle, subtitle, projects } = input;
  if (projects.length === 0) {
    return;
  }

  if (groupingMode === "path" || groupKey === UNGROUPED_KEY) {
    let node = roots.get(groupKey);
    if (!node) {
      node = {
        key: groupKey,
        title: displayTitle,
        fullPath: displayTitle,
        subtitle,
        depth: 0,
        children: new Map(),
        projects: [],
      };
      roots.set(groupKey, node);
    }
    node.projects.push(...projects);
    return;
  }

  const segments = rawTitle
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  const pathSegments = segments.length > 0 ? segments : [displayTitle];

  let levelMap = roots;
  let currentNode: MutableFolderNode<ProjectRefT, WorkspaceRefT> | null = null;
  let fullPath = "";
  let lowerPath = "";

  for (let depth = 0; depth < pathSegments.length; depth += 1) {
    const segment = pathSegments[depth];
    const lowerSegment = segment.toLowerCase();
    fullPath = depth === 0 ? segment : `${fullPath}/${segment}`;
    lowerPath = depth === 0 ? lowerSegment : `${lowerPath}/${lowerSegment}`;
    const nodeKey = `prefix:${lowerPath}`;
    let existing = levelMap.get(nodeKey);
    if (!existing) {
      existing = {
        key: nodeKey,
        title: segment,
        fullPath,
        subtitle: null,
        depth,
        children: new Map(),
        projects: [],
      };
      levelMap.set(nodeKey, existing);
    }
    currentNode = existing;
    levelMap = existing.children;
  }

  if (currentNode) {
    currentNode.projects.push(...projects);
  }
}

function finalizeFolderNodes<
  ProjectRefT extends { readonly key: string },
  WorkspaceRefT extends { readonly key: string },
>(
  nodeMap: Map<string, MutableFolderNode<ProjectRefT, WorkspaceRefT>>,
): SidebarGroupEntry<ProjectRefT, WorkspaceRefT>[] {
  const entries = Array.from(nodeMap.values()).sort((left, right) => {
    const leftUngrouped = left.key === UNGROUPED_KEY;
    const rightUngrouped = right.key === UNGROUPED_KEY;
    if (leftUngrouped !== rightUngrouped) {
      return leftUngrouped ? 1 : -1;
    }
    return compareText(left.title, right.title);
  });

  const result: SidebarGroupEntry<ProjectRefT, WorkspaceRefT>[] = [];
  for (const node of entries) {
    const subfolders = finalizeFolderNodes(node.children);
    let directWorkspaceCount = 0;
    let bestIndicator: WorkspaceIndicator | null = null;
    let bestRank = Number.POSITIVE_INFINITY;
    let containsActive = false;

    for (const item of node.projects) {
      directWorkspaceCount += item.workspaces.length;
      if (item.containsActive) {
        containsActive = true;
      }
      if (item.indicator && item.indicator !== "done") {
        const rank = indicatorPriority(item.indicator);
        if (rank < bestRank) {
          bestIndicator = item.indicator;
          bestRank = rank;
        }
      }
    }

    let subWorkspaceCount = 0;
    let subProjectCount = 0;
    for (const item of subfolders) {
      subWorkspaceCount += item.workspaceCount;
      subProjectCount += item.projectCount;
      if (item.containsActive) {
        containsActive = true;
      }
      if (item.indicator && item.indicator !== "done") {
        const rank = indicatorPriority(item.indicator);
        if (rank < bestRank) {
          bestIndicator = item.indicator;
          bestRank = rank;
        }
      }
    }

    const projectCount = node.projects.length + subProjectCount;
    if (projectCount === 0) {
      continue;
    }

    result.push({
      key: node.key,
      title: node.title,
      fullPath: node.fullPath,
      subtitle: node.subtitle,
      depth: node.depth,
      subfolders,
      projects: node.projects,
      workspaceCount: directWorkspaceCount + subWorkspaceCount,
      projectCount,
      indicator: bestIndicator,
      containsActive,
    });
  }
  return result;
}

export function buildSidebarProjection<
  ProjectRefT extends { readonly key: string },
  WorkspaceRefT extends { readonly key: string },
>(input: {
  readonly groupingMode: SidebarGroupingMode;
  readonly projectGroups: readonly ProjectGroupBucket<ProjectRefT>[];
  readonly allUnpinnedByProject: ReadonlyMap<string, readonly WorkspaceRefT[]>;
  readonly matchedUnpinnedByProject: ReadonlyMap<string, readonly WorkspaceRefT[]>;
  readonly pinnedCountByProject: ReadonlyMap<string, number>;
  readonly indicatorByProject: ReadonlyMap<string, WorkspaceIndicator>;
  readonly matchedProjectKeys: ReadonlySet<string>;
  readonly activeWorkspaceKey: string | null;
  readonly isSearching: boolean;
  readonly hideEmptyProjects: boolean;
}): SidebarViewProjection<ProjectRefT, WorkspaceRefT> {
  const {
    groupingMode,
    projectGroups,
    allUnpinnedByProject,
    matchedUnpinnedByProject,
    pinnedCountByProject,
    indicatorByProject,
    matchedProjectKeys,
    activeWorkspaceKey,
    isSearching,
    hideEmptyProjects,
  } = input;

  const pathLabels =
    groupingMode === "path"
      ? buildDisambiguatedPathLabels(
          projectGroups.map((group) => group.title ?? group.key.replace(/^path:/, "")),
        )
      : null;

  const allRoots = new Map<string, MutableFolderNode<ProjectRefT, WorkspaceRefT>>();

  for (const group of projectGroups) {
    const rawTitle = group.title ?? group.key;
    const normalizedPath = groupingMode === "path" ? normalizePath(rawTitle) : null;
    const displayTitle =
      groupingMode === "path" && normalizedPath && pathLabels
        ? (pathLabels.get(normalizedPath) ?? rawTitle)
        : rawTitle;
    const subtitle =
      groupingMode === "path" && normalizedPath && normalizedPath !== displayTitle
        ? normalizedPath
        : null;

    const entries: SidebarProjectEntry<ProjectRefT, WorkspaceRefT>[] = [];

    for (const projectRef of group.items) {
      const allWs = allUnpinnedByProject.get(projectRef.key) ?? [];
      const pinnedCount = pinnedCountByProject.get(projectRef.key) ?? 0;
      const indicator = indicatorByProject.get(projectRef.key) ?? null;

      let visibleWs: readonly WorkspaceRefT[];
      if (isSearching) {
        const projectMatched = matchedProjectKeys.has(projectRef.key);
        const matchedWs = matchedUnpinnedByProject.get(projectRef.key) ?? [];
        if (projectMatched) {
          visibleWs = allWs;
        } else if (matchedWs.length > 0) {
          visibleWs = matchedWs;
        } else {
          continue;
        }
      } else {
        visibleWs = allWs;
      }

      const isEmpty = allWs.length === 0;
      const containsActive =
        activeWorkspaceKey !== null && visibleWs.some((ws) => ws.key === activeWorkspaceKey);

      entries.push({
        ref: projectRef,
        workspaces: visibleWs,
        totalUnpinnedCount: allWs.length,
        pinnedCount,
        isEmpty,
        indicator,
        containsActive,
      });
    }

    insertFolderProjects(allRoots, {
      groupingMode,
      groupKey: group.key,
      rawTitle,
      displayTitle,
      subtitle,
      projects: entries,
    });
  }

  const allGroups = finalizeFolderNodes(allRoots);
  const mainGroups: SidebarGroupEntry<ProjectRefT, WorkspaceRefT>[] = [];
  const emptyGroups: SidebarGroupEntry<ProjectRefT, WorkspaceRefT>[] = [];
  let emptyProjectCount = 0;
  let totalVisibleWorkspaces = 0;

  for (const group of allGroups) {
    if (!isSearching && hideEmptyProjects && group.workspaceCount === 0) {
      emptyGroups.push(group);
      emptyProjectCount += group.projectCount;
    } else if (!isSearching && hideEmptyProjects && group.key === UNGROUPED_KEY) {
      const activeProjects: SidebarProjectEntry<ProjectRefT, WorkspaceRefT>[] = [];
      const idleProjects: SidebarProjectEntry<ProjectRefT, WorkspaceRefT>[] = [];
      for (const entry of group.projects) {
        if (entry.isEmpty) {
          idleProjects.push(entry);
        } else {
          activeProjects.push(entry);
        }
      }
      if (idleProjects.length === 0) {
        mainGroups.push(group);
        totalVisibleWorkspaces += group.workspaceCount;
      } else {
        const makeFlatGroup = (projects: SidebarProjectEntry<ProjectRefT, WorkspaceRefT>[]) =>
          finalizeFolderNodes(
            new Map([
              [
                group.key,
                {
                  key: group.key,
                  title: group.title,
                  fullPath: group.fullPath,
                  subtitle: group.subtitle,
                  depth: group.depth,
                  children: new Map(),
                  projects,
                },
              ],
            ]),
          )[0];
        const mainUngrouped = makeFlatGroup(activeProjects);
        const emptyUngrouped = makeFlatGroup(idleProjects);
        if (mainUngrouped) {
          mainGroups.push(mainUngrouped);
          totalVisibleWorkspaces += mainUngrouped.workspaceCount;
        }
        if (emptyUngrouped) {
          emptyGroups.push(emptyUngrouped);
          emptyProjectCount += emptyUngrouped.projectCount;
        }
      }
    } else {
      mainGroups.push(group);
      totalVisibleWorkspaces += group.workspaceCount;
    }
  }

  return {
    mainGroups,
    emptyGroups,
    emptyProjectCount,
    totalVisibleWorkspaces,
    isSearching,
  };
}



export function countsForBotWorkspaceVisibility(agent: { background?: boolean; archivedAt?: string | null }) {
  return !agent.archivedAt && !agent.background;
}

export function isBotSubagent(
  agent: Pick<PluginAgentSnapshot, "hostId" | "parentAgentId" | "labels">,
  botAgentIds: ReadonlySet<string>,
  botHostId: string | null,
): boolean {
  const parentHostId = agent.labels["paseo.parent-server-id"] ?? agent.hostId;
  if (!botHostId || parentHostId !== botHostId) return false;
  const labeledParent = agent.labels["paseo.parent-agent-id"];
  return Boolean(
    (agent.parentAgentId && botAgentIds.has(agent.parentAgentId)) ||
    (labeledParent && botAgentIds.has(labeledParent)),
  );
}

export function botWorkspaceThreadGroup(
  agent: Pick<PluginAgentSnapshot, "id" | "hostId" | "parentAgentId" | "labels" | "background"> & {
    archivedAt?: string | null;
  },
  botAgentIds: ReadonlySet<string>,
  botHostId: string | null,
): "bot-thread" | "non-bot-thread" | null {
  if (!countsForBotWorkspaceVisibility(agent)) return null;
  if (agent.hostId === botHostId && botAgentIds.has(agent.id)) return "bot-thread";
  return isBotSubagent(agent, botAgentIds, botHostId) ? null : "non-bot-thread";
}

export function isUpstreamWorkspace(ws: { metadata?: Readonly<Record<string, unknown>> | null }) {
  const id = ws.metadata?.[UPSTREAM_BOT_LABEL];
  return typeof id === "string" && id.trim().length > 0;
}

export function isUpstreamShell(
  ws: { ref: { key: string }; metadata?: Readonly<Record<string, unknown>> | null },
  ordinaryKeys: ReadonlySet<string>,
) {
  return isUpstreamWorkspace(ws) && !ordinaryKeys.has(ws.ref.key);
}

export function isUpstreamProject(
  project: { ref: { key: string }; rootPath: string; displayName: string },
  shellProjects: ReadonlySet<string>,
) {
  return /(?:^|\/)paseo-bots?\/shared\/Bots$/i.test(normalizePath(project.rootPath)) ||
    (project.displayName === "Bots" && shellProjects.has(project.ref.key));
}

export function shouldHideBotWorkspace(
  ws: { ref: { key: string }; hostId: string; metadata?: Readonly<Record<string, unknown>> | null },
  botHostId: string | null,
  botOnlyKeys: ReadonlySet<string>,
  nonBotKeys: ReadonlySet<string>,
): boolean {
  if (!botHostId || ws.hostId !== botHostId || nonBotKeys.has(ws.ref.key)) return false;
  if (botOnlyKeys.has(ws.ref.key)) return true;
  const owner = ws.metadata && Object.hasOwn(ws.metadata, BOT_ID_METADATA_KEY)
    ? ws.metadata[BOT_ID_METADATA_KEY]
    : null;
  return typeof owner === "string" && owner.trim().length > 0;
}

export interface SurfacedBotInput {
  readonly activeAgentId?: string | null;
  readonly activeWorkspaceId?: string | null;
  readonly threads: readonly {
    readonly agentId: string;
    readonly workspaceId: string;
    readonly endedAt?: string | null;
  }[];
}

export interface SurfacedBotTargets {
  readonly agentIds: ReadonlySet<string>;
  readonly workspaceKeys: ReadonlySet<string>;
}

export function collectSurfacedBotTargets(input: {
  readonly bots: readonly SurfacedBotInput[];
  readonly hostId: string | null;
  readonly collapsed: boolean;
  readonly hasError: boolean;
}): SurfacedBotTargets {
  const agentIds = new Set<string>();
  const workspaceKeys = new Set<string>();
  if (!input.hostId || input.collapsed || input.hasError) {
    return { agentIds, workspaceKeys };
  }
  for (const bot of input.bots) {
    const openThreads = bot.threads.filter((thread) => !thread.endedAt);
    if (openThreads.length > 0) {
      for (const thread of openThreads) {
        const agentId = thread.agentId.trim();
        if (agentId) {
          agentIds.add(agentId);
        }
        const workspaceId = thread.workspaceId.trim();
        if (workspaceId) {
          workspaceKeys.add(JSON.stringify([input.hostId, workspaceId]));
        }
      }
    } else if (bot.activeAgentId?.trim()) {
      agentIds.add(bot.activeAgentId.trim());
      const activeWorkspaceId = bot.activeWorkspaceId?.trim();
      if (activeWorkspaceId) {
        workspaceKeys.add(JSON.stringify([input.hostId, activeWorkspaceId]));
      }
    }
  }
  return { agentIds, workspaceKeys };
}

export function countHiddenUnreadWorkspaces(input: {
  readonly allUnreadWorkspaceKeys: ReadonlySet<string>;
  readonly visibleUnreadWorkspaceKeys: ReadonlySet<string>;
  readonly surfacedPendingWorkspaceKeys?: ReadonlySet<string>;
  readonly surfacedBotWorkspaceKeys?: ReadonlySet<string>;
  readonly unreadNonBotAgentWorkspaceKeys?: ReadonlySet<string>;
}): number {
  let hiddenCount = 0;
  for (const key of input.allUnreadWorkspaceKeys) {
    if (input.visibleUnreadWorkspaceKeys.has(key)) {
      continue;
    }
    if (input.surfacedPendingWorkspaceKeys?.has(key)) {
      continue;
    }
    if (
      input.surfacedBotWorkspaceKeys?.has(key) &&
      !(input.unreadNonBotAgentWorkspaceKeys?.has(key) ?? false)
    ) {
      continue;
    }
    hiddenCount += 1;
  }
  return hiddenCount;
}

export function isForegroundUnread(agent: AgentUnreadInput): boolean {
  return !agent.background && agent.status !== "closed" && agent.requiresAttention;
}

export function canArchiveFinishedSubagent(agent: AgentUnreadInput &
  Pick<PluginAgentSnapshot, "attentionReason" | "backgroundWork" | "metadata">): boolean {
  return !agent.background && (agent.status === "idle" || agent.status === "error") &&
    agent.attentionReason !== "permission" && agent.backgroundWork?.count === 0 &&
    !agent.metadata?.[BOT_ID_METADATA_KEY] && !agent.labels?.[BOT_ID_METADATA_KEY] &&
    (isDelegatedSubagent(agent) || isFactoryRunAgent(agent.labels));
}
