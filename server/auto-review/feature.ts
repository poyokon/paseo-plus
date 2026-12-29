import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { autoReviewSettings, readReviews, reviewRecord, type ReviewRecord } from "../../shared/auto-review";
import type { TestAssessment } from "../../shared/factory";
import { writeJsonAtomic } from "../data-dir";
import {
  factoryOperations, matchesMerge, isLocalCheck, formatFactoryStagePolicy, localChecksFor, resolveFactoryWorker, trackPendingReview, type LocalChecks,
} from "../factory/local-checks";
import { redactSecrets, withAbort } from "../next-prompt/predictor";
import {
  registerPermissionBeforeHook, sanitizeDenyMessage, type PermissionBeforeDecision, type PermissionBeforeEvent,
} from "../permission-hook";
import { collectContext, collectRootEvidence, continuation, followUp, injection, type RootEvidence } from "./context";
import { guardianBackend, type GuardianMeta } from "./guardian";
import {
  testReadTarget, testCategory, authorizedShape, classifyOperation, explicitProhibition, factorySensitive,
  formatToolLabel, inspectOnceActions, isDirectTypecheck, readOnlyFileTool, readOnlyMcpTool, restriction, sensitive,
} from "./policy";
import { testFileProof, localProof, publicationTarget, verifyApprovedMerge } from "./repository";
import { assessment, verdict, type Reviewer } from "./reviewer";

type Event = PermissionBeforeEvent;
type Handle = ReturnType<PluginHookContext["paseo"]["agents"]["ref"]>;
type Job = { agentId: string; request: string; controller: AbortController };
type Session = { number: number; turn: number; id: string; denied: boolean[]; seen: Set<string> };

export type UpstreamBotWorkspace = {
  cwd: string | null;
  chatWorkspace: "visible" | "background";
};

export type AutoReviewOptions = {
  historyFile?: string | null;
  onManualPermission?: (event: PermissionBeforeEvent, paseo: PluginHookContext["paseo"]) => Promise<void>;
  discoverUpstreamBots?: () => Promise<readonly UpstreamBotWorkspace[]>;
};

const PASSTHROUGH: PermissionBeforeDecision = { type: "passthrough" };
const historySchema = z.array(reviewRecord).max(50);

const FACTORY_WORKSPACE_METADATA_KEYS = [
  "paseo-plus.factory.owner",
  "paseo-plus.factory.runId",
  "paseo-plus.factory-run",
  "paseo-plus.factory-v2-run",
] as const;

const PASEO_PLUS_BOT_METADATA_KEYS = [
  "paseo-plus.bot-id",
  "paseo-plus.bot-background",
  "paseo-plus.bot-topic-workspace",
] as const;

function clipText(text: string, maxLength: number): string {
  let clipped = text.length > maxLength ? text.slice(0, maxLength) : text;
  if (clipped.length > 0) {
    const last = clipped.charCodeAt(clipped.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) {
      clipped = clipped.slice(0, -1);
    }
  }
  return clipped.trimEnd();
}

function sanitizeRationale(raw: string | undefined, maxLength = 160): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "");
  const redacted = redactSecrets(cleaned).replace(/\s+/g, " ").trim();
  if (!redacted || sensitive(redacted) || injection.test(redacted)) return undefined;
  const clipped = clipText(redacted, maxLength);
  return clipped || undefined;
}

function isInsideDir(root: string, target: string): boolean {
  const rel = relative(root, target);
  return Boolean(rel) && !isAbsolute(rel) && rel.split(sep)[0] !== "..";
}

function hasNonEmptyString(record: Readonly<Record<string, unknown>> | undefined, key: string): string | null {
  const value = record?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function hasUpstreamBotMetadata(record: Readonly<Record<string, unknown>> | undefined): boolean {
  if (!record) return false;
  return Object.entries(record).some(([key, value]) =>
    (key.startsWith("paseo-bots.") || key.startsWith("paseo-bots:")) &&
    (typeof value === "string" ? value.trim().length > 0 : value !== null && value !== undefined && value !== false),
  );
}

async function isUpstreamBotsDataDir(cwd: string): Promise<boolean> {
  const paseoHome = process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
  const dataRoot = join(paseoHome, "plugin-data", "paseo-bots");
  const [canonicalRoot, canonicalCwd] = await Promise.all([
    realpath(dataRoot).catch(() => null),
    realpath(cwd).catch(() => null),
  ]);
  return Boolean(canonicalRoot && canonicalCwd && isInsideDir(canonicalRoot, canonicalCwd));
}

async function normalizeDir(path: string): Promise<string> {
  return realpath(path).catch(() => resolve(path));
}

async function matchesDiscoveredUpstreamBot(
  cwd: string,
  signal: AbortSignal,
  discoverUpstreamBots?: AutoReviewOptions["discoverUpstreamBots"],
): Promise<boolean> {
  if (!discoverUpstreamBots) return false;
  const bots = await withAbort(discoverUpstreamBots(), signal).catch(() => []);
  const normalizedCwd = await normalizeDir(cwd);
  for (const bot of bots) {
    if (signal.aborted) return false;
    if (bot.chatWorkspace !== "background" || typeof bot.cwd !== "string" || !bot.cwd.trim()) continue;
    if (await normalizeDir(bot.cwd) === normalizedCwd) return true;
  }
  return false;
}

type TrustedWorkspaceOptions = {
  projectId?: string;
  allowManagedBotBackground?: boolean;
  agentMetadata?: Readonly<Record<string, unknown>>;
  subagent?: boolean;
  discoverUpstreamBots?: AutoReviewOptions["discoverUpstreamBots"];
};

async function trustedWorkspace(
  paseo: PluginHookContext["paseo"],
  id: string,
  cwd: string,
  signal: AbortSignal,
  options: TrustedWorkspaceOptions = {},
): Promise<boolean> {
  const workspace = await withAbort(paseo.workspaces.ref(id).refresh(), signal);
  if (!workspace || workspace.id !== id || (options.projectId && workspace.projectId !== options.projectId) ||
      workspace.internal || (workspace.workspaceDirectory ?? workspace.projectRootPath) !== cwd ||
      workspace.archivingAt || (workspace.setupStatus && workspace.setupStatus !== "completed") ||
      ("untrusted" in workspace && workspace.untrusted)) {
    return false;
  }
  if (!workspace.background) return true;
  if (!options.allowManagedBotBackground) return false;
  const wsMeta = "metadata" in workspace && workspace.metadata && typeof workspace.metadata === "object"
    ? (workspace.metadata as Readonly<Record<string, unknown>>)
    : undefined;
  if (wsMeta && FACTORY_WORKSPACE_METADATA_KEYS.some((key) => wsMeta[key] !== undefined && wsMeta[key] !== null)) {
    return false;
  }
  if (wsMeta && PASEO_PLUS_BOT_METADATA_KEYS.some((key) => wsMeta[key] !== undefined && wsMeta[key] !== null)) {
    const botId = hasNonEmptyString(wsMeta, "paseo-plus.bot-id");
    const botBg = hasNonEmptyString(wsMeta, "paseo-plus.bot-background");
    if (!botId || !botBg || wsMeta["paseo-plus.bot-topic-workspace"] != null) return false;
    const rawAgentBotId = options.agentMetadata?.["paseo-plus.bot-id"];
    if (options.subagent) {
      return rawAgentBotId === undefined || rawAgentBotId === null || rawAgentBotId === botId;
    }
    return rawAgentBotId === botId;
  }
  if (hasUpstreamBotMetadata(wsMeta) || hasUpstreamBotMetadata(options.agentMetadata)) {
    return true;
  }
  if (await isUpstreamBotsDataDir(cwd)) {
    return true;
  }
  return matchesDiscoveredUpstreamBot(cwd, signal, options.discoverUpstreamBots);
}

type ParentSource = { parentAgentId?: unknown; labels?: Readonly<Record<string, unknown>> };

function readParentId(source: ParentSource): { ok: true; id: string | null } | { ok: false } {
  const rawDirect = "parentAgentId" in source ? source.parentAgentId : undefined;
  if (rawDirect !== undefined && rawDirect !== null && typeof rawDirect !== "string") return { ok: false };
  const direct = typeof rawDirect === "string" ? rawDirect : null;
  if (direct !== null && (!direct || direct !== direct.trim())) return { ok: false };

  const rawLabel = source.labels && Object.hasOwn(source.labels, "paseo.parent-agent-id")
    ? source.labels["paseo.parent-agent-id"]
    : undefined;
  if (rawLabel !== undefined && rawLabel !== null && typeof rawLabel !== "string") return { ok: false };
  const label = typeof rawLabel === "string" ? rawLabel : null;
  if (label !== null && (!label || label !== label.trim())) return { ok: false };

  if (direct && label && direct !== label) return { ok: false };
  return { ok: true, id: direct ?? label };
}

type TurnCheck =
  | {
      ok: true;
      turnId: string;
      model: string | null;
      mode: string | null;
      parentAgentId: string | null;
      hasSnapshotMetadata: boolean;
      agentMetadata?: Readonly<Record<string, unknown>>;
    }
  | { ok: false; skip: string; mode?: string | null; model?: string | null; status?: string | null; bg?: boolean };

async function currentTurn(handle: Handle, { agent }: Event, signal: AbortSignal, checks?: LocalChecks): Promise<TurnCheck> {
  const snapshot = (await withAbort(handle.refresh(), signal))?.agent;
  if (!snapshot) return { ok: false, skip: "no_snapshot" };
  const meta = { mode: snapshot.currentModeId, model: snapshot.model, status: snapshot.status, bg: Boolean(snapshot.background) };
  if (snapshot.id !== agent.id) return { ok: false, skip: "id_mismatch", ...meta };
  if (snapshot.provider !== "antigravity") return { ok: false, skip: "provider", ...meta };
  const eligibleMode = checks?.stageId
    ? ["auto", "plan", "accept-edits", "default"].includes(snapshot.currentModeId ?? "")
    : snapshot.currentModeId === "auto";
  if (!eligibleMode) return { ok: false, skip: "mode", ...meta };
  if (!/^gemini-[\w.-]+$/i.test(snapshot.model ?? "")) return { ok: false, skip: "model", ...meta };
  if (snapshot.cwd !== agent.cwd) return { ok: false, skip: "cwd", ...meta };
  if (snapshot.workspaceId !== agent.workspaceId) return { ok: false, skip: "workspace", ...meta };
  if (Boolean(snapshot.background) !== Boolean(checks)) return { ok: false, skip: "background", ...meta };
  if (!checks && snapshot.labels?.["paseo-plus.factory-run"] !== undefined) return { ok: false, skip: "no_factory_worker", ...meta };
  if (checks?.runId && (snapshot.labels["paseo-plus.factory-run"] !== checks.runId ||
      snapshot.labels["paseo-plus.factory-role"] !== checks.role)) return { ok: false, skip: "worker_identity", ...meta };
  if (snapshot.internal || snapshot.archivedAt) return { ok: false, skip: "archived_or_internal", ...meta };
  if (snapshot.status !== "running") return { ok: false, skip: "status", ...meta };
  const agentParent = readParentId(agent as ParentSource);
  const snapshotParent = readParentId(snapshot as ParentSource);
  if (!agentParent.ok || !snapshotParent.ok || snapshotParent.id !== agentParent.id || snapshotParent.id === agent.id) {
    return { ok: false, skip: "parent_mismatch", ...meta };
  }
  const parentAgentId = snapshotParent.id;
  if (checks && parentAgentId) return { ok: false, skip: "parent_agent", ...meta };
  const turnId = snapshot.activeTurn?.turnId;
  if (!turnId) return { ok: false, skip: "no_turn", ...meta };
  if (["paseo.schedule-id", "paseo.schedule-run"].some((key) => Object.hasOwn(snapshot.labels, key))) {
    return { ok: false, skip: "label", ...meta };
  }
  const hasSnapshotMetadata = "metadata" in snapshot;
  const agentMetadata = hasSnapshotMetadata && snapshot.metadata && typeof snapshot.metadata === "object"
    ? (snapshot.metadata as Readonly<Record<string, unknown>>)
    : undefined;
  return { ok: true, turnId, model: snapshot.model, mode: snapshot.currentModeId ?? null, parentAgentId, hasSnapshotMetadata, agentMetadata };
}

async function resolveRootEvidence(
  paseo: PluginHookContext["paseo"],
  agentId: string,
  parentAgentId: string,
  signal: AbortSignal,
): Promise<RootEvidence | null> {
  const visited = new Set<string>([agentId]);
  let currentId = parentAgentId;
  for (let hop = 0; hop < 3; hop++) {
    if (!currentId || visited.has(currentId)) return null;
    visited.add(currentId);
    const parentHandle = paseo.agents.ref(currentId);
    const snapshot = (await withAbort(parentHandle.refresh(), signal).catch(() => null))?.agent;
    if (!snapshot || snapshot.id !== currentId || snapshot.internal || snapshot.archivedAt || snapshot.background) return null;
    if (["paseo.schedule-id", "paseo.schedule-run"].some((key) => Object.hasOwn(snapshot.labels, key))) return null;
    const nextParent = readParentId(snapshot as ParentSource);
    if (!nextParent.ok) return null;
    if (!nextParent.id) {
      const page = await withAbort(parentHandle.timeline.refetch({ direction: "tail", limit: 64, wholeTurns: true }), signal).catch(() => null);
      if (!page || page.error) return null;
      return collectRootEvidence(page.entries);
    }
    currentId = nextParent.id;
  }
  return null;
}

async function contextFor(
  handle: Handle,
  turn: string,
  cwd: string,
  signal: AbortSignal,
  checks?: LocalChecks,
  options?: { subagent?: boolean },
) {
  let page = await withAbort(handle.timeline.refetch({ direction: "tail", limit: 256, wholeTurns: true }), signal);
  let entries = page.entries;
  for (let depth = 0; ; depth++) {
    if (page.error) return { detail: "no_context_timeline_error" };
    if (page.agent?.activeTurn && page.agent.activeTurn.turnId !== turn) return { detail: "no_context_turn_mismatch" };
    const needsOlder = checks?.stageId
      ? entries.every(entry => entry.turnId === turn && entry.item.type !== "user_message")
      : !checks && !entries.some(entry => entry.item.type === "user_message");
    if (!needsOlder || !page.hasOlder || !entries.length) break;
    if (!page.startCursor || depth >= 3) return { detail: "no_context_truncated" };
    const older = await withAbort(handle.timeline.refetch({
      direction: "before", cursor: page.startCursor, limit: 256, wholeTurns: true,
    }), signal);
    if (page.epoch == null || older.epoch !== page.epoch || !older.entries.length) return { detail: "no_context_page_changed" };
    entries = [...older.entries, ...entries];
    page = older;
  }
  return collectContext(entries, turn, cwd, checks, options);
}

function logReview(payload: Record<string, unknown>) {
  console.log("[auto-review]", JSON.stringify(payload));
}

function limited({ denied }: Session) {
  return (denied.length >= 3 && denied.slice(-3).every(Boolean)) || denied.filter(Boolean).length >= 10;
}

export function registerAutoReview(
  server: PluginServerContext,
  review?: Reviewer,
  timeoutMs = 24_000,
  backend = guardianBackend(),
  isBotInspection = (_agentId: string) => false,
  options?: AutoReviewOptions,
) {
  const settings = server.registerSettings(autoReviewSettings);
  const jobs = new Map<string, Job>();
  const queues = new Map<string, { tail: Promise<void>; count: number }>();
  const sessions = new Map<string, Session>();
  const records: ReviewRecord[] = [];
  const historyFile = options?.historyFile ?? null;
  let historyLoaded = !historyFile;
  let writeQueue: Promise<void> = Promise.resolve();
  let closed = false;
  const loaded: Promise<void> = historyFile
    ? readFile(historyFile, "utf8")
        .then((raw) => {
          const parsed = historySchema.safeParse(JSON.parse(raw));
          if (parsed.success) {
            const merged = [...records, ...parsed.data].slice(0, 50);
            records.splice(0, records.length, ...merged);
          }
        })
        .catch(() => {})
        .finally(() => {
          historyLoaded = true;
        })
    : Promise.resolve();

  function persistRecords() {
    if (!historyFile) return;
    writeQueue = writeQueue
      .then(() => loaded)
      .then(() => writeJsonAtomic(historyFile, records.slice(0, 50)))
      .catch(() => {});
  }

  server.handle(readReviews, (): ReviewRecord[] | Promise<ReviewRecord[]> =>
    historyLoaded ? records.slice() : loaded.then((): ReviewRecord[] => records.slice()));
  let sequence = 0;

  function cancel(agentId?: string) {
    backend.close(agentId);
    for (const job of jobs.values()) {
      if (!agentId || job.agentId === agentId) job.controller.abort();
    }
  }

  function forget(id: string) {
    cancel(id);
    sessions.delete(id);
  }

  function handlePermission(incoming: Event, ctx: PluginHookContext): Promise<PermissionBeforeDecision> {
    const done = resolvePermission(incoming, ctx);
    if (incoming.agent.background) {
      trackPendingReview(incoming.agent.id, incoming.request.id, done.then(() => {}));
    }
    return done;
  }

  async function resolvePermission(incoming: Event, { paseo, signal: hostSignal }: PluginHookContext): Promise<PermissionBeforeDecision> {
    if (incoming.agent.provider !== "antigravity") {
      return PASSTHROUGH;
    }
    let checks = incoming.agent.background ? localChecksFor(incoming.agent.id) : undefined;
    if (incoming.agent.background && !checks) {
      const snap = await withAbort(paseo.agents.ref(incoming.agent.id).refresh(), hostSignal).catch(() => null);
      const runId = snap?.agent.labels?.["paseo-plus.factory-run"];
      if (runId) checks = await withAbort(resolveFactoryWorker(incoming.agent.id, runId), hostSignal).catch(() => undefined);
    }
    if (incoming.agent.background && (!checks || !checks.current() ||
        checks.workspaceId !== incoming.agent.workspaceId || checks.cwd !== incoming.agent.cwd)) {
      const toolName = formatToolLabel(incoming.request);
      logReview({
        event: "skip",
        skip: !checks ? "no_factory_worker" : "factory_worker_mismatch",
        agent: incoming.agent.id.slice(0, 8),
        requestId: incoming.request.id.slice(0, 48),
        ...(toolName ? { toolName } : {}),
        bg: true,
      });
      return PASSTHROUGH;
    }
    return enqueuePermission(incoming, { paseo, signal: hostSignal }, checks);
  }

  function enqueuePermission(
    incoming: Event,
    ctx: Pick<PluginHookContext, "paseo" | "signal">,
    checks?: LocalChecks,
  ): Promise<PermissionBeforeDecision> {
    const event = structuredClone(incoming);
    const { agent, request } = event;
    const agentParent = readParentId(agent as ParentSource);
    if (closed || ctx.signal.aborted || agent.provider !== "antigravity" ||
        !agentParent.ok || (checks && agentParent.id) || !agent.workspaceId || !agent.cwd || agent.cwd.length > 1024 ||
        (checks?.stageId ? factorySensitive(agent.cwd) : sensitive(agent.cwd, false)) || injection.test(agent.cwd)) {
      if (!closed && !ctx.signal.aborted && agent.provider === "antigravity") {
        const toolName = formatToolLabel(request);
        logReview({
          event: "skip",
          skip: "enqueue_guard",
          agent: agent.id.slice(0, 8),
          requestId: request.id.slice(0, 48),
          ...(toolName ? { toolName } : {}),
          provider: agent.provider,
          hasParent: Boolean(agentParent.ok && agentParent.id),
          hasWorkspace: Boolean(agent.workspaceId),
        });
        checks?.reportReview?.(request.id, "skipped", "enqueue_guard");
      }
      return Promise.resolve(PASSTHROUGH);
    }
    const key = agent.id + "\0" + request.id;
    if (jobs.has(key)) return Promise.resolve(PASSTHROUGH);

    const existing = queues.get(agent.id);
    const busy = (!existing && queues.size >= 4) || (existing ? existing.count >= 8 : false);
    if (busy) {
      return reviewPermission(incoming, event, key, undefined, ctx, checks, true);
    }

    const job: Job = { agentId: agent.id, request: request.id, controller: new AbortController() };
    jobs.set(key, job);
    const entry = existing ?? { tail: Promise.resolve(), count: 0 };
    entry.count++;
    const run = entry.tail.then(() => reviewPermission(incoming, event, key, job, ctx, checks, false));
    const settled = run.then(() => {}, () => {});
    entry.tail = settled;
    queues.set(agent.id, entry);
    void settled.finally(() => {
      entry.count--;
      if (entry.count <= 0 && queues.get(agent.id) === entry) queues.delete(agent.id);
    });
    return run;
  }

  async function reviewPermission(
    incoming: Event,
    event: Event,
    jobKey: string,
    job: Job | undefined,
    { paseo, signal: hostSignal }: Pick<PluginHookContext, "paseo" | "signal">,
    checks: LocalChecks | undefined,
    busy: boolean,
  ): Promise<PermissionBeforeDecision> {
    const { agent, request } = event;
    if (closed || hostSignal.aborted || job?.controller.signal.aborted) {
      if (job && jobs.get(jobKey) === job) jobs.delete(jobKey);
      return PASSTHROUGH;
    }
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    const totalTimeout = AbortSignal.timeout(timeoutMs);
    const signal = job
      ? AbortSignal.any([job.controller.signal, hostSignal, totalTimeout])
      : AbortSignal.any([hostSignal, totalTimeout]);
    let reviewTimeout: AbortSignal | undefined;
    let record: ReviewRecord | undefined;
    let state: Session | undefined;
    let reviewed = false;
    let test: TestAssessment | undefined;
    let detail: string | null = null;
    let rationale: string | undefined;
    let toolLabel = formatToolLabel(request);
    try {
      const start = await withAbort(settings.read(), signal);
      if (closed || start.status !== "ready" || !start.values.enabled) {
        if (!closed) {
          logReview({
            event: "skip",
            skip: start.status !== "ready" ? "settings_not_ready" : "disabled",
            agent: agent.id.slice(0, 8),
            requestId: request.id.slice(0, 48),
            ...(toolLabel ? { toolName: toolLabel } : {}),
          });
        }
        return PASSTHROUGH;
      }
      const { revision } = start;
      const values = structuredClone(start.values);
      const handle = paseo.agents.ref(agent.id);
      const turnCheck = await currentTurn(handle, event, signal, checks);
      if (!turnCheck.ok || closed || signal.aborted) {
        if (!turnCheck.ok && !closed && !signal.aborted) {
          logReview({
            event: "skip",
            skip: turnCheck.skip,
            agent: agent.id.slice(0, 8),
            requestId: request.id.slice(0, 48),
            ...(toolLabel ? { toolName: toolLabel } : {}),
            mode: turnCheck.mode,
            model: turnCheck.model,
            status: turnCheck.status,
            bg: turnCheck.bg,
            hasChecks: Boolean(checks),
          });
        }
        return PASSTHROUGH;
      }
      const turn = turnCheck;
      state = sessions.get(agent.id);
      if (!state) {
        if (sessions.size >= 256) return PASSTHROUGH;
        state = { number: ++sequence, turn: 0, id: "", denied: [], seen: new Set() };
        sessions.set(agent.id, state);
      }
      if (busy && state.id !== turn.turnId) return PASSTHROUGH;
      if (state.id !== turn.turnId) {
        state.id = turn.turnId;
        state.turn++;
        state.denied = [];
        state.seen.clear();
      }
      if (state.seen.has(request.id) || state.seen.size >= 512) return PASSTHROUGH;
      state.seen.add(request.id);
      const policy = checks?.stageId === "test" && checks.role === "tester" && checks.runId ? checks.testPolicy : undefined;
      const policyRevision = policy?.revision();
      const mode = policy && await withAbort(policy.read(), signal);
      if (mode && mode !== "off") test = { mode, category: "other", eligible: false };
      const classified = classifyOperation(event.request, agent.cwd, Boolean(checks?.stageId));
      const operation = "operation" in classified ? classified.operation : null;
      toolLabel = formatToolLabel(request, operation);
      const actionCheck = inspectOnceActions(event.request);
      record = {
        time: Date.now(),
        session: state.number,
        turn: state.turn,
        decision: "manual",
        risk: "unknown",
        kind: operation?.kind ?? "other",
        reason: "unsupported",
      };
      if (busy) { record.reason = "busy"; return PASSTHROUGH; }
      if (limited(state)) { record.reason = "limit"; return PASSTHROUGH; }
      if (!operation) { detail = "reject" in classified ? classified.reject : "unsupported"; return PASSTHROUGH; }
      if (!actionCheck.ok) { detail = actionCheck.reason; return PASSTHROUGH; }
      if ("command" in operation && injection.test(operation.command)) { detail = "command_injection"; return PASSTHROUGH; }
      record.reason = "context";
      let rootEvidence: RootEvidence | undefined;
      if (turn.parentAgentId) {
        const resolved = await resolveRootEvidence(paseo, agent.id, turn.parentAgentId, signal);
        if (!resolved) { detail = "no_parent_context"; return PASSTHROUGH; }
        rootEvidence = resolved;
      }
      const context = await contextFor(handle, turn.turnId, agent.cwd, signal, checks, { subagent: Boolean(turn.parentAgentId) });
      if ("detail" in context) { detail = context.detail; return PASSTHROUGH; }
      const instruction = context.messages.at(-1)!.text;
      const publishing = operation.kind === "push" || operation.kind === "pr";
      if (checks) {
        if (!checks.current()) { detail = "factory_inactive"; return PASSTHROUGH; }
        if (!checks.stageId && (restriction(instruction) ||
            (operation.kind !== "inspect" && operation.kind !== "test") || operation.outsideSandbox ||
            !isLocalCheck(operation.command) || localChecksFor(agent.id) !== checks)) {
          detail = "factory_local_check";
          return PASSTHROUGH;
        }
      } else if ((publishing || ["models", "providers", "tabs"].includes(operation.kind)) &&
          !authorizedShape(instruction, operation)) {
        detail = "unauthorized_shape";
        return PASSTHROUGH;
      }
      if (!checks && operation.kind === "inspect" &&
          /^(?:请)?(?:仅|只)?(?:检查|查看|列出|读取|看看)|^(?:please )?(?:only )?(?:list|read|show|inspect|check)\s/i.test(instruction) &&
          /(?:只看|只列出|只查看|仅检查)|(?:查看|列出|读取|检查)\s+[\w./-]|^(?:please )?(?:only )?(?:list|read|show|inspect|check)\s+[\w./-]+[.!]?$/i.test(instruction) &&
          !authorizedShape(instruction, operation)) {
        detail = "narrow_inspect";
        return PASSTHROUGH;
      }
      if (!checks && continuation.test(instruction) &&
          !context.messages.slice(0, -1).some(item => !followUp(item.text))) {
        detail = "continuation";
        return PASSTHROUGH;
      }
      const readTarget = test && testReadTarget(operation, agent.cwd);
      const candidate = readTarget ?? operation;
      const active = mode === "reads" || mode === "verify";
      if (test) {
        const trustedPrompt = Boolean(checks?.prompt || (policy?.promptHash && policy.promptHash === context.factoryPromptHash));
        const category = trustedPrompt && turn.mode === "auto" && !context.hasImages && (readTarget || request.name === "run_command")
          ? testCategory(candidate, instruction, request.input) : "other";
        test.category = category;
        if (active && (category === "other" || (category === "verification" && mode !== "verify"))) {
          detail = "test_scope";
          return PASSTHROUGH;
        }
      }
      const proofTargets = () => checks?.stageId ? factoryOperations(checks, operation) : [operation];
      const targets = proofTargets();
      if (!targets) { detail = "factory_stage"; return PASSTHROUGH; }
      const merge = checks?.stageId === "closing" && checks.approvedMerge && matchesMerge(operation, checks.approvedMerge)
        ? structuredClone(checks.approvedMerge) : undefined;
      const prohibited = explicitProhibition(instruction, operation);
      record.reason = "target";
      const workspaceId = agent.workspaceId;
      const workspaceTrustOptions: TrustedWorkspaceOptions = {
        projectId: active ? policy?.projectId : undefined,
        allowManagedBotBackground: Boolean(!checks && !agent.background),
        agentMetadata: turn.hasSnapshotMetadata
          ? turn.agentMetadata
          : (agent.metadata && typeof agent.metadata === "object" ? agent.metadata : undefined),
        subagent: Boolean(turn.parentAgentId),
        discoverUpstreamBots: options?.discoverUpstreamBots,
      };
      if (!workspaceId || !await trustedWorkspace(paseo, workspaceId, agent.cwd, signal, workspaceTrustOptions)) {
        detail = "untrusted_workspace";
        return PASSTHROUGH;
      }
      const target = await withAbort(publicationTarget(operation, agent.cwd, signal), signal).catch(() => null);
      if (publishing && (!target || (!checks && !authorizedShape(instruction, operation, target.defaultRef)))) {
        detail = "publication_target";
        return PASSTHROUGH;
      }
      if (target && context.tools.some(({ scope, check, value }) => scope === "workspace" &&
        ((check === "branch" && value !== target.branch) || (check === "revision" && value !== target.head)))) {
        detail = "check_mismatch";
        return PASSTHROUGH;
      }
      const verifyMerge = async () => {
        if (!merge) return;
        if (!isDeepStrictEqual(merge, checks?.approvedMerge)) throw new Error("Merge target changed");
        await verifyApprovedMerge(merge, agent.cwd, signal);
      };
      const collectProofs = () => active ? Promise.all([testFileProof(candidate, agent.cwd, signal)]) :
        Promise.all(targets.map(item => localProof(item, agent.cwd, signal, !!checks?.stageId)));
      await withAbort(verifyMerge(), signal);
      detail = "local_proof";
      const proofs = await withAbort(collectProofs(), signal);
      detail = null;
      if (test && test.category !== "other") {
        test.eligible = active || Boolean(await withAbort(trustedWorkspace(paseo, workspaceId, agent.cwd, signal, {
          ...workspaceTrustOptions,
          projectId: policy?.projectId,
        }), signal).catch(() => false)) && await withAbort(testFileProof(candidate, agent.cwd, signal), signal).then(() => true, () => false);
      }
      const proof = proofs.find(value => value !== null);
      const evidence = {
        instruction: checks?.stageId ? formatFactoryStagePolicy(checks) +
          (active && test?.category === "verification" ? "\n项目允许单条本地测试、检查和构建。须独立核验实际风险与用户限制，不能扩大授权。" : "") :
          checks && "command" in operation ? instruction + "\n用户在工厂中仅授权本地检查单条命令 " + operation.command : instruction,
        cwd: agent.cwd, operation, target,
        ...(context.hasImages && { hasImages: true }),
        ...(context.messages.length > 1 && { priorInstructions: context.messages.slice(0, -1).map((m) => m.text) }),
        ...(context.tools.length && { untrustedChecks: context.tools }),
        ...(context.assistant.length && { untrustedAssistant: context.assistant }),
        ...(context.recentTools.length && { untrustedTools: context.recentTools }),
        ...(rootEvidence && { rootEvidence }),
        ...(proof && "directory" in proof && { local: { directory: proof.directory, size: proof.size } }),
      };
      signal.throwIfAborted();
      record.reason = "error";
      record.turns = context.messages.length;
      record.checks = context.tools.length;
      record.unverifiedChecks = context.tools.filter((fact) => fact.scope === "unverified").length;
      record.verified = target ? "git" : proof ? "file" : "workspace";
      reviewed = true;
      const testerDirectRead = Boolean(active && test?.eligible && ["git", "source", "evidence"].includes(test.category) && !prohibited);
      const rootRestricted = Boolean(rootEvidence?.messages.some((message) =>
        message.role === "user" && (explicitProhibition(message.text, operation) ||
          restriction(message.text.replace(/只读|\bread.only\b/gi, "")))));
      const interactiveDirectRead = Boolean(!checks && !prohibited && !rootRestricted && !context.hasImages &&
        !restriction(instruction.replace(/只读|\bread.only\b/gi, "")) &&
        (operation.kind === "inspect" ||
          (operation.kind === "test" && isDirectTypecheck(operation.command)) ||
          (operation.kind === "tool" && !operation.mcp && readOnlyFileTool(operation.toolName, operation.detailType)) ||
          (operation.kind === "tool" && !operation.detailType && !operation.filePath && !operation.oldPath && !operation.newPath && readOnlyMcpTool(operation.mcp))));
      const directFastPath = testerDirectRead || interactiveDirectRead;
      const meta: GuardianMeta = {};
      let reviewSignal = signal;
      if (!directFastPath && timeoutMs >= 6_000) {
        const budgetMs = Math.max(1_000, deadline - Date.now() - 2_500);
        reviewTimeout = AbortSignal.timeout(budgetMs);
        reviewSignal = AbortSignal.any([signal, reviewTimeout]);
      }
      const result = assessment.safeParse(testerDirectRead
        ? { decision: "allow", risk: "low", authorization: "explicit" }
        : interactiveDirectRead
          ? { decision: "allow", risk: "low", authorization: "necessary" }
          : await withAbort(review ? review(evidence, values, reviewSignal)
            : backend.review(agent.id, turn.turnId, evidence, values, reviewSignal, record, meta), reviewSignal));
      rationale = meta.rationale;
      if (!result.success) return PASSTHROUGH;
      const { risk, authorization } = result.data;
      record.risk = risk;
      const allowHigh = !checks && !turn.parentAgentId && values.allowExplicitHighRisk;
      const decision = verdict(result.data, operation, allowHigh);
      record.reason = risk === "critical" || (risk === "high" && (!allowHigh || authorization === "explicit"))
        ? "risk" : "unclear";
      const nativeDenial = decision === "deny" && record.backend === "guardian";
      if (decision === "manual" || (!nativeDenial && (decision === "deny") !== prohibited)) return PASSTHROUGH;
      record.reason = "changed";
      if (!directFastPath) {
        if (target && !isDeepStrictEqual(target, await withAbort(publicationTarget(operation, agent.cwd, signal), signal).catch(() => null))) {
          detail = "target_changed"; return PASSTHROUGH;
        }
        if (!await trustedWorkspace(paseo, workspaceId, agent.cwd, signal, workspaceTrustOptions)) {
          detail = "untrusted_workspace";
          return PASSTHROUGH;
        }
        const latestContext = await contextFor(handle, turn.turnId, agent.cwd, signal, checks, { subagent: Boolean(turn.parentAgentId) });
        if ("detail" in latestContext) { detail = latestContext.detail; return PASSTHROUGH; }
        if (latestContext.factoryPromptHash !== context.factoryPromptHash || latestContext.hasImages !== context.hasImages ||
            !isDeepStrictEqual(context.messages, latestContext.messages) ||
            (target && !isDeepStrictEqual(context.tools, latestContext.tools))) { detail = "context_changed"; return PASSTHROUGH; }
        await withAbort(verifyMerge(), signal);
        const latest = await withAbort(settings.read(), signal);
        if (latest.status !== "ready" || latest.revision !== revision || !isDeepStrictEqual(latest.values, values)) {
          detail = "settings_changed"; return PASSTHROUGH;
        }
        const recheck = await currentTurn(handle, event, signal, checks);
        if (!recheck.ok) { detail = "turn_" + recheck.skip; return PASSTHROUGH; }
        if (!isDeepStrictEqual(recheck, turn)) { detail = "turn_changed"; return PASSTHROUGH; }
        detail = "proof_changed";
        if (!isDeepStrictEqual(targets, proofTargets()) ||
            !isDeepStrictEqual(proofs, await withAbort(collectProofs(), signal))) return PASSTHROUGH;
        if (policy && (await withAbort(policy.read(), signal) !== mode || policy.revision() !== policyRevision)) {
          detail = "test_policy_changed";
          return PASSTHROUGH;
        }
      } else if (policy && policy.revision() !== policyRevision) {
        detail = "test_policy_changed";
        return PASSTHROUGH;
      }
      detail = null;
      signal.throwIfAborted();
      if (closed || !isDeepStrictEqual(incoming, event) || state.id !== turn.turnId || limited(state)) {
        detail = "state_changed"; return PASSTHROUGH;
      }
      if (checks && (!checks.current() || (checks.prompt && localChecksFor(agent.id) !== checks))) {
        detail = "checks_inactive"; return PASSTHROUGH;
      }
      const denyRationale = sanitizeRationale(rationale, 240) ?? "";
      const outcome: PermissionBeforeDecision = decision === "allow"
        ? { type: "allow" }
        : {
            type: "deny",
            message: sanitizeDenyMessage(
              (nativeDenial
                ? (denyRationale ? "Guardian denied this operation: " + denyRationale : "Guardian denied this operation.")
                : "Auto-review denied this operation as contradicting user intent or restrictions.") +
              " Do not retry or bypass. Use a materially safer alternative or stop and ask the user.",
            ),
          };
      record.decision = decision;
      record.reason = nativeDenial ? "rejected" : authorization;
      return outcome;
    } catch {
      if (record) {
        if (reviewTimeout?.aborted || totalTimeout.aborted) record.reason = "timeout";
        else if (signal.aborted) record.reason = "canceled";
        else if (record.reason !== "target" && record.reason !== "changed") record.reason = "error";
      }
      return PASSTHROUGH;
    } finally {
      if (job && jobs.get(jobKey) === job) jobs.delete(jobKey);
      const factoryReason = detail && (["factory_stage", "local_proof"].includes(detail) ||
        (test && ["test_scope", "test_policy_changed", "proof_changed", "untrusted_workspace", "checks_inactive"].includes(detail)));
      if (!closed) checks?.reportReview?.(request.id, record?.decision ?? "skipped",
        factoryReason && detail ? detail : record?.reason ?? "unavailable", test);
      if (!closed && record && state) {
        if (reviewed && state.turn === record.turn) {
          state.denied.push(record.decision === "deny");
          if (state.denied.length > 50) state.denied.shift();
        }
        const durationMs = Math.max(0, Date.now() - startedAt);
        const safeDetail = detail ? detail.slice(0, 64) : undefined;
        const safeRecordRationale = sanitizeRationale(rationale, 160);
        records.unshift({
          ...record,
          time: Date.now(),
          ...(toolLabel ? { toolName: toolLabel } : {}),
          ...(safeDetail ? { detail: safeDetail } : {}),
          ms: durationMs,
          ...(safeRecordRationale ? { rationale: safeRecordRationale } : {}),
        });
        if (records.length > 50) records.pop();
        persistRecords();
        logReview({
          event: "done",
          agent: agent.id.slice(0, 8),
          requestId: request.id.slice(0, 48),
          ...(toolLabel ? { toolName: toolLabel } : {}),
          hasChecks: Boolean(checks),
          detailType: request.detail?.type ?? null,
          kind: record.kind,
          decision: record.decision,
          risk: record.risk,
          reason: record.reason,
          ...(safeDetail ? { detail: safeDetail } : {}),
          ...(safeRecordRationale ? { rationale: safeRecordRationale } : {}),
          backend: record.backend ?? null,
          ms: durationMs,
        });
      }
    }
  }

  const stops = [
    registerPermissionBeforeHook(server, async (event, context) => {
      if (isBotInspection(event.agent.id)) return PASSTHROUGH;
      const decision = await handlePermission(event, context).catch((): PermissionBeforeDecision => PASSTHROUGH);
      if (!closed && !context.signal.aborted && decision.type === "passthrough" && options?.onManualPermission) {
        const notifySignal = AbortSignal.any([context.signal, AbortSignal.timeout(2_000)]);
        await withAbort(options.onManualPermission(event, context.paseo), notifySignal).catch(() => {});
      }
      return decision;
    }),
    server.addHook("agent.turn.after", async ({ agent, turnId }) => {
      if (!turnId || !sessions.get(agent.id)?.id || sessions.get(agent.id)?.id === turnId) cancel(agent.id);
    }),
    server.addHook("agent.close.after", async ({ agent }) => forget(agent.id)),
    server.addHook("agent.archive.after", async ({ agent }) => forget(agent.id)),
    settings.subscribe(() => cancel()),
  ];
  return async () => {
    closed = true;
    cancel();
    sessions.clear();
    await loaded;
    await writeQueue;
    records.length = 0;
    await Promise.all(stops.map((stop) => stop()));
  };
}
