import { pendingBotTitle } from "../../shared/auto-title";
import { BOT_ID_METADATA_KEY, boundBotId, getOpenBotThreads, isActiveBotAgent, isExcludedBotSession, normalizeProviderId, type BotDraft, type BotRecord, type BotThreadRef } from "../../shared/bots";

export function newBotDraft(): BotDraft {
  return {
    name: "",
    roleTitle: "",
    avatar: { kind: "icon", value: "Bot", accent: "#6366F1" },
    persona: { systemPrompt: "", tone: "" },
    runtime: { provider: "", model: "" },
    scope: { mode: "all_projects", projectIds: [] },
  };
}

export function sidebarCompanions(bots: readonly BotRecord[], limit = 3, order: readonly string[] = []) {
  const pinned = bots.filter(bot => bot.pinned);
  const rank = new Map(order.map((id, index) => [id, index]));
  const sorted = pinned.length
    ? sortBots(pinned).sort((a, b) => (rank.get(a.id) ?? order.length) - (rank.get(b.id) ?? order.length))
    : [...bots].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  return sorted.slice(0, limit);
}

export function sortBots<T extends Pick<BotRecord, "id" | "name" | "pinned">>(bots: readonly T[]) {
  return [...bots].sort((a, b) => Number(b.pinned) - Number(a.pinned) ||
    a.name.localeCompare(b.name, "zh-CN") || a.id.localeCompare(b.id));
}

export function botOwnerIds(bots: readonly BotRecord[]) {
  return new Set(bots.flatMap((bot) => [
    ...bot.threads.map((thread) => thread.agentId),
    ...(bot.activeAgentId ? [bot.activeAgentId] : []),
  ]));
}

type SidebarAgent = Parameters<typeof isExcludedBotSession>[0] & {
  id: string;
  title: string | null;
  status: string;
  archivedAt?: string | null;
}

export function isAdoptable(agent: SidebarAgent, bots: readonly BotRecord[], owned: ReadonlySet<string>, query: string) {
  const term = query.trim().toLowerCase();
  return !agent.archivedAt && agent.status !== "closed" && !isExcludedBotSession(agent) &&
    !owned.has(agent.id) && !bots.some((bot) => bot.id === boundBotId(agent)) &&
    (!term || agent.id.toLowerCase().includes(term) || agent.title?.toLowerCase().includes(term) === true);
}

export function isVisibleUnarchivedAgent(agent: { id: string; archivedAt?: string | null }) {
  return !agent.archivedAt;
}

export function idleAdoptionBots(bots: readonly BotRecord[], visibleAgents: readonly { id: string }[]) {
  const visibleIds = new Set(visibleAgents.map(({ id }) => id));
  return bots.filter(({ activeAgentId }) => !activeAgentId || !visibleIds.has(activeAgentId));
}

export function botOnlyWorkspaceKeys(owned: readonly string[], visible: readonly string[]): Set<string> {
  const ordinary = new Set(visible);
  return new Set(owned.filter((key) => !ordinary.has(key)));
}

export function botStatus(status: string | null | undefined) {
  if (status === "running" || status === "initializing") return { label: "运行中", tone: "info" } as const;
  if (status === "idle") return { label: "空闲", tone: "success" } as const;
  if (status === "error") return { label: "在线，有错误", tone: "danger" } as const;
  return { label: "待命", tone: "muted" } as const;
}

export type BotIndicatorTone = "warning" | "danger" | "info" | "success" | "muted";

export type BotThreadSignal = {
  readonly tone: BotIndicatorTone;
  readonly unread: boolean;
};

const INDICATOR_PRIORITY: Record<BotIndicatorTone, number> = {
  muted: 0,
  success: 1,
  info: 2,
  danger: 3,
  warning: 4,
};

const INDICATOR_LABELS: Record<BotIndicatorTone, string> = {
  warning: "待审批",
  danger: "在线，有错误",
  info: "运行中",
  success: "空闲",
  muted: "待命",
};

export function botAgentIndicator(
  agent: { status?: string | null; attentionReason?: string | null } | null | undefined,
): { label: string; tone: BotIndicatorTone } {
  if (agent?.attentionReason === "permission") return { label: INDICATOR_LABELS.warning, tone: "warning" };
  if (agent?.status === "error") return { label: INDICATOR_LABELS.danger, tone: "danger" };
  if (agent?.status === "running" || agent?.status === "initializing") return { label: INDICATOR_LABELS.info, tone: "info" };
  if (agent?.status === "idle") return { label: INDICATOR_LABELS.success, tone: "success" };
  return { label: INDICATOR_LABELS.muted, tone: "muted" };
}

export function isBotAgentUnread(
  agent: { status?: string | null; requiresAttention?: boolean | null; background?: boolean | null } | null | undefined,
): boolean {
  return Boolean(agent && !agent.background && agent.status !== "closed" && agent.requiresAttention);
}

export function aggregateBotSignals(
  signals: readonly BotThreadSignal[],
): { label: string; tone: BotIndicatorTone; unreadCount: number } {
  let bestTone: BotIndicatorTone = "muted";
  let unreadCount = 0;
  for (const signal of signals) {
    if (INDICATOR_PRIORITY[signal.tone] > INDICATOR_PRIORITY[bestTone]) {
      bestTone = signal.tone;
    }
    if (signal.unread) unreadCount += 1;
  }
  return { label: INDICATOR_LABELS[bestTone], tone: bestTone, unreadCount };
}

export type BotRuntime = BotDraft["runtime"];

export type BotRuntimeTransition = {
  provider?: string;
  model?: string;
  thinkingOptionId?: string;
  allowedThinkingOptionIds?: readonly string[];
};

export { normalizeProviderId };

function buildBotRuntime(
  provider: string,
  model: string,
  extras: Pick<BotRuntime, "thinkingOptionId" | "modeId" | "options">,
): BotRuntime {
  const runtime: BotRuntime = { provider, model };
  if (extras.thinkingOptionId !== undefined) runtime.thinkingOptionId = extras.thinkingOptionId;
  if (extras.modeId !== undefined) runtime.modeId = extras.modeId;
  if (extras.options !== undefined) runtime.options = extras.options;
  return runtime;
}

export function transitionBotRuntime(current: BotRuntime, next: BotRuntimeTransition): BotRuntime {
  const provider = next.provider ?? current.provider;
  const model = next.model ?? current.model;
  if (normalizeProviderId(current.provider) !== normalizeProviderId(provider)) {
    return buildBotRuntime(provider, model, { thinkingOptionId: next.thinkingOptionId });
  }
  if (current.model.trim() === model.trim()) {
    return buildBotRuntime(provider, model, {
      thinkingOptionId: current.thinkingOptionId,
      modeId: current.modeId,
      options: current.options,
    });
  }
  const thinkingCompatible = current.thinkingOptionId !== undefined && (
    !next.allowedThinkingOptionIds || next.allowedThinkingOptionIds.includes(current.thinkingOptionId)
  );
  return buildBotRuntime(provider, model, {
    thinkingOptionId: next.thinkingOptionId !== undefined
      ? next.thinkingOptionId
      : thinkingCompatible
        ? current.thinkingOptionId
        : undefined,
    modeId: current.modeId,
    options: current.options,
  });
}

export type BotAllowedAction = BotRecord["autonomy"]["allowedActions"][number];

export const BOT_ACTION_LABELS: Record<BotAllowedAction, string> = {
  factory_launch_preview: "启动预览任务",
  factory_control_change: "要求修改",
  factory_control_retry: "重试工厂任务",
  factory_control_resume: "恢复工厂任务",
  dispatch_readonly_review: "发起只读审查",
};

export const BOT_AUTONOMY_LABELS: Record<BotRecord["autonomy"]["mode"], string> = {
  confirm_each_action: "逐项确认",
  report_only: "仅汇报",
  internal_autonomous: "内部自主",
  custom: "自定义",
};

export function formatBotRpcError(error: unknown, fallback = "操作失败，请稍后重试。"): string {
  const raw = typeof error === "string"
    ? error
    : error instanceof Error
      ? error.message
      : typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
        ? error.message
        : "";
  let message = raw.trim();
  while (/^(?:Error|Request failed):\s*/i.test(message)) {
    message = message.replace(/^(?:Error|Request failed):\s*/i, "").trim();
  }
  while (/(?:^|\s)(?:requestType|requestId|code)=\S+\s*$/.test(message)) {
    message = message.replace(/(?:^|\s)(?:requestType|requestId|code)=\S+\s*$/, "").trim();
  }
  message = message.replace(/\s*\((?:requestType|requestId|code)=[^)]*\)\s*$/g, "").trim();
  return message || fallback;
}

const CLOCK_PATTERN = /^(?:([01]\d)|2([0-3])):([0-5]\d)$/;

function shiftClockTime(value: string, deltaMinutes: number): string | null {
  if (!CLOCK_PATTERN.test(value.trim())) return null;
  const [hours, minutes] = value.trim().split(":").map(Number);
  const total = (((hours * 60 + minutes + deltaMinutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

export function localClockToUtc(value: string, offsetMinutes = new Date().getTimezoneOffset()): string | null {
  return shiftClockTime(value, offsetMinutes);
}

export function utcClockToLocal(value: string, offsetMinutes = new Date().getTimezoneOffset()): string | null {
  return shiftClockTime(value, -offsetMinutes);
}

export function threadDisplayTitle(
  thread: Pick<BotThreadRef, "title" | "agentId">,
  index: number,
  agentTitle?: string | null,
  botName?: string,
  metadata?: Readonly<Record<string, unknown>> | null,
): string {
  const explicit = thread.title?.trim();
  if (explicit) return explicit;
  let derived = pendingBotTitle(agentTitle, metadata) ?? agentTitle?.trim() ?? "";
  const trimmedBot = botName?.trim() ?? "";
  if (trimmedBot) {
    const prefix = `${trimmedBot} · `;
    if (derived.startsWith(prefix)) {
      derived = derived.slice(prefix.length).trim();
    } else if (derived === trimmedBot || derived === `${trimmedBot} ·`) {
      derived = "";
    }
  }
  return derived || `话题 ${index + 1}`;
}

export function formatUtcOffsetLabel(offsetMinutes = new Date().getTimezoneOffset()): string {
  if (offsetMinutes === 0) return "UTC";
  const sign = offsetMinutes < 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const hours = Math.floor(abs / 60);
  const minutes = abs % 60;
  return minutes === 0 ? `UTC${sign}${hours}` : `UTC${sign}${hours}:${String(minutes).padStart(2, "0")}`;
}

const DEFAULT_BOT_WORKSPACES_SUFFIX = "/bot-workspaces";
const MIN_BOT_DISAMBIGUATION_LENGTH = 6;
const BOT_LEAF_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

export function normalizeBotProjectPath(rawPath: string): string {
  return rawPath.trim().replaceAll("\\", "/").replace(/\/+/g, "/").replace(/\/+$/, "");
}

function sanitizeBotProjectLabel(name: string, id: string): string {
  const trimmed = name.trim();
  return trimmed ? trimmed.replaceAll("/", "／") : id;
}

export interface BotProjectDisplayNameIndex {
  readonly labelsById: ReadonlyMap<string, string>;
  readonly workspaceRoot: string | null;
  readonly sharedProjectId: string | null;
}

export type BotProjectNameInput = {
  readonly id?: string | null;
  readonly hostId: string;
  readonly displayName: string;
  readonly rootPath?: string | null;
};

export function buildBotProjectDisplayNameIndex(
  bots: readonly Pick<BotRecord, "id" | "name">[],
  workspaceRoot?: string | null,
  sharedProjectId?: string | null,
): BotProjectDisplayNameIndex {
  const trimmedRoot = workspaceRoot?.trim() ?? "";
  const normalizedWorkspaceRoot = trimmedRoot.length > 0 ? normalizeBotProjectPath(trimmedRoot) : null;
  const trimmedProjectId = sharedProjectId?.trim() ?? "";
  const normalizedSharedProjectId = trimmedProjectId.length > 0 ? trimmedProjectId : null;
  const idCounts = new Map<string, number>();
  const labelByUniqueId = new Map<string, string>();
  for (const bot of bots) {
    if (bot.id.length === 0) continue;
    idCounts.set(bot.id, (idCounts.get(bot.id) ?? 0) + 1);
    if (!labelByUniqueId.has(bot.id)) {
      labelByUniqueId.set(bot.id, sanitizeBotProjectLabel(bot.name, bot.id));
    }
  }
  const idsByLabel = new Map<string, string[]>();
  for (const [id, label] of labelByUniqueId) {
    if ((idCounts.get(id) ?? 0) > 1) continue;
    const bucket = idsByLabel.get(label);
    if (bucket) {
      bucket.push(id);
    } else {
      idsByLabel.set(label, [id]);
    }
  }
  const labelsById = new Map<string, string>();
  for (const [label, ids] of idsByLabel) {
    if (ids.length === 1) {
      labelsById.set(ids[0]!, `bots/${label}`);
      continue;
    }
    const maxLen = Math.max(...ids.map((id) => id.length));
    let prefixLen = MIN_BOT_DISAMBIGUATION_LENGTH;
    while (prefixLen < maxLen) {
      const prefixes = new Set(ids.map((id) => id.slice(0, prefixLen)));
      if (prefixes.size === ids.length) break;
      prefixLen += 1;
    }
    for (const id of ids) {
      labelsById.set(id, `bots/${label} (${id.slice(0, prefixLen)})`);
    }
  }
  return {
    labelsById,
    workspaceRoot: normalizedWorkspaceRoot,
    sharedProjectId: normalizedSharedProjectId,
  };
}

function isSharedBotProjectRootPath(
  rawRoot: string,
  normalizedWorkspaceRoot: string | null,
): boolean {
  const normalizedRoot = normalizeBotProjectPath(rawRoot);
  if (!normalizedRoot) return false;
  if (normalizedWorkspaceRoot !== null && normalizedRoot === normalizedWorkspaceRoot) {
    return true;
  }
  return normalizedRoot.endsWith(DEFAULT_BOT_WORKSPACES_SUFFIX);
}

export function isBotWorkspaceProjectPath(
  rawRoot: string | null | undefined,
  workspaceRoot?: string | null,
): boolean {
  const trimmed = rawRoot?.trim() ?? "";
  if (!trimmed) return false;
  const trimmedRoot = workspaceRoot?.trim() ?? "";
  const normalizedWorkspaceRoot = trimmedRoot.length > 0 ? normalizeBotProjectPath(trimmedRoot) : null;
  if (isSharedBotProjectRootPath(trimmed, normalizedWorkspaceRoot)) return true;
  const normalizedRoot = normalizeBotProjectPath(trimmed);
  const lastSlash = normalizedRoot.lastIndexOf("/");
  if (lastSlash < 0) return false;
  const parent = normalizedRoot.slice(0, lastSlash);
  const leaf = normalizedRoot.slice(lastSlash + 1);
  if (!BOT_LEAF_ID_PATTERN.test(leaf)) return false;
  return (normalizedWorkspaceRoot !== null && parent === normalizedWorkspaceRoot) ||
    parent.endsWith(DEFAULT_BOT_WORKSPACES_SUFFIX);
}

function matchDedicatedBotIdByRootPath(
  rawRoot: string,
  index: BotProjectDisplayNameIndex,
): string | null {
  const normalizedRoot = normalizeBotProjectPath(rawRoot);
  const lastSlash = normalizedRoot.lastIndexOf("/");
  if (lastSlash < 0) return null;
  const parent = normalizedRoot.slice(0, lastSlash);
  const leaf = normalizedRoot.slice(lastSlash + 1);
  if (!leaf) return null;
  const matchesWorkspaceRoot = index.workspaceRoot !== null && parent === index.workspaceRoot;
  const matchesDefaultRoot = parent.endsWith(DEFAULT_BOT_WORKSPACES_SUFFIX);
  if (!matchesWorkspaceRoot && !matchesDefaultRoot) return null;
  return index.labelsById.has(leaf) ? leaf : null;
}

export function isDedicatedBotProject(
  project: BotProjectNameInput,
  index: BotProjectDisplayNameIndex,
  botsHostId: string | null,
): boolean {
  if (!botsHostId || project.hostId !== botsHostId) {
    return false;
  }
  if (project.id && index.sharedProjectId && project.id === index.sharedProjectId) {
    return true;
  }
  const rawRoot = project.rootPath?.trim() ?? "";
  if (rawRoot.length > 0) {
    if (isSharedBotProjectRootPath(rawRoot, index.workspaceRoot)) {
      return true;
    }
    if (index.labelsById.size === 0) return false;
    return matchDedicatedBotIdByRootPath(rawRoot, index) !== null;
  }
  if (index.labelsById.size === 0) return false;
  if (index.labelsById.has(project.displayName)) return true;
  for (const label of index.labelsById.values()) {
    if (label === project.displayName) return true;
  }
  return false;
}

export function resolveBotProjectDisplayName(
  project: BotProjectNameInput,
  index: BotProjectDisplayNameIndex,
  botsHostId: string | null,
): string {
  if (
    !botsHostId ||
    project.hostId !== botsHostId ||
    project.displayName.includes("/")
  ) {
    return project.displayName;
  }
  const rawRoot = project.rootPath?.trim() ?? "";
  if (rawRoot.length > 0 && isSharedBotProjectRootPath(rawRoot, index.workspaceRoot)) {
    return "bots";
  }
  if (index.labelsById.size === 0) {
    return project.displayName;
  }
  if (rawRoot.length === 0) {
    return index.labelsById.get(project.displayName) ?? project.displayName;
  }
  const matchedId = matchDedicatedBotIdByRootPath(rawRoot, index);
  return matchedId ? index.labelsById.get(matchedId) ?? project.displayName : project.displayName;
}

export function botProjectDisplayName(
  project: BotProjectNameInput,
  bots: readonly Pick<BotRecord, "id" | "name">[],
  botsHostId: string | null,
  workspaceRoot?: string | null,
  sharedProjectId?: string | null,
): string {
  return resolveBotProjectDisplayName(
    project,
    buildBotProjectDisplayNameIndex(bots, workspaceRoot, sharedProjectId),
    botsHostId,
  );
}

export function chunkBotGridRows<T>(items: readonly T[], columns = 2): readonly (readonly T[])[] {
  const safeColumns = Math.max(1, Math.floor(columns));
  const rows: T[][] = [];
  for (let index = 0; index < items.length; index += safeColumns) {
    rows.push(items.slice(index, index + safeColumns));
  }
  return rows;
}

export function sidebarBotTopics(bot: Pick<BotRecord, "threads" | "activeAgentId">): (Pick<BotThreadRef, "agentId" | "title"> & Partial<Pick<BotThreadRef, "createdAt">>)[] {
  const openThreads = getOpenBotThreads(bot);
  const active = bot.activeAgentId;
  if (active && isActiveBotAgent(bot, active) && !openThreads.some(({ agentId }) => agentId === active)) {
    return [{ agentId: active }, ...openThreads];
  }
  return openThreads;
}

export function toggleExpandedBotId(current: string | null, botId: string): string | null {
  return current === botId ? null : botId;
}

export function resolveExpandedBotId(
  current: string | null,
  visibleBots: readonly Pick<BotRecord, "id">[],
): string | null {
  if (!current) return null;
  return visibleBots.some((bot) => bot.id === current) ? current : null;
}

export function findActiveBotId(
  bots: readonly (Pick<BotRecord, "id" | "activeAgentId"> & { readonly threads: readonly Pick<BotThreadRef, "agentId">[] })[],
  activeAgentId: string | null | undefined,
): string | null {
  const target = activeAgentId?.trim();
  if (!target) return null;
  for (const bot of bots) {
    if (bot.activeAgentId === target || bot.threads.some((thread) => thread.agentId === target)) {
      return bot.id;
    }
  }
  return null;
}

export function isBotTopicActive(threadAgentId: string, activeAgentId: string | null | undefined): boolean {
  return threadAgentId === activeAgentId;
}

export interface BotWorkspaceLookup<BotT extends Pick<BotRecord, "id" | "name" | "avatar"> = BotRecord> {
  readonly byId: ReadonlyMap<string, BotT>;
  readonly byWorkspaceKey: ReadonlyMap<string, BotT>;
}

export function buildBotWorkspaceLookup<
  BotT extends Pick<BotRecord, "id" | "name" | "avatar"> & {
    readonly threads: readonly Pick<BotThreadRef, "workspaceId">[];
  },
>(
  bots: readonly BotT[],
  hostId: string | null,
): BotWorkspaceLookup<BotT> {
  const byId = new Map<string, BotT>();
  const byWorkspaceKey = new Map<string, BotT>();
  if (!hostId) return { byId, byWorkspaceKey };
  for (const bot of bots) {
    byId.set(bot.id, bot);
    for (const thread of bot.threads) {
      const workspaceId = thread.workspaceId.trim();
      if (!workspaceId) continue;
      const key = JSON.stringify([hostId, workspaceId]);
      if (!byWorkspaceKey.has(key)) byWorkspaceKey.set(key, bot);
    }
  }
  return { byId, byWorkspaceKey };
}

export function resolveWorkspaceBot<BotT extends Pick<BotRecord, "id" | "name" | "avatar">>(
  workspace: {
    readonly ref: { readonly key: string };
    readonly hostId: string;
    readonly metadata?: Readonly<Record<string, unknown>> | null;
  },
  lookup: BotWorkspaceLookup<BotT>,
  botsHostId: string | null,
): BotT | null {
  if (!botsHostId || workspace.hostId !== botsHostId) return null;
  const rawOwner = workspace.metadata && Object.hasOwn(workspace.metadata, BOT_ID_METADATA_KEY)
    ? workspace.metadata[BOT_ID_METADATA_KEY]
    : null;
  if (typeof rawOwner === "string") {
    const byMeta = lookup.byId.get(rawOwner.trim());
    if (byMeta) return byMeta;
  }
  return lookup.byWorkspaceKey.get(workspace.ref.key) ?? null;
}
