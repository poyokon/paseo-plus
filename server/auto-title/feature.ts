import { backgroundPaseo } from "../background-paseo";
import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  AUTO_TITLE_DONE_METADATA_KEY,
  AUTO_TITLE_PENDING_KEY,
  pendingBotTitle,
  AUTO_TITLE_EXPLICIT_METADATA_KEY,
  autoTitleSettings,
  isDefaultDerivedAgentTitle,
  readPaseoTitlePromptRpc,
  renameAgentTitleRpc,
  sanitizeAutoTitleText,
  type AutoTitleSettingsValues,
} from "../../shared/auto-title";
import { BOT_BACKGROUND_METADATA_KEY, BOT_ID_METADATA_KEY, BOT_TOPIC_WORKSPACE_METADATA_KEY } from "../../shared/bots";
import { DEFAULT_NEXT_PROMPT_SETTINGS, type NextPromptSettingsValues } from "../../shared/next-prompt";
import { PredictionError, readRecentConversation, redactSecrets, withAbort } from "../next-prompt/predictor";
import {
  applyAgentTitleViaCli,
  applyWorkspaceTitleViaCli,
  generateAutoAgentTitle,
  readPaseoMetadataInstructions,
  type AutoTitleMessage,
} from "./namer";

type RenameResult = RpcOutput<typeof renameAgentTitleRpc>;

const EXCLUDED_LABELS = [
  "paseo.parent-agent-id",
  "paseo.parent-server-id",
  "paseo-team-manager.role",
  "paseo-plus.factory-run",
  "paseo.schedule-id",
  "paseo.schedule-run",
  "observatory.role",
];
const DEFAULT_DEBOUNCE_MS = 1_200;
const MANUAL_TITLE_MAX_LENGTH = 60;

export type RegisterAutoTitleOptions = {
  readBackendSettings?: () => Promise<NextPromptSettingsValues>;
  readPaseoInstructions?: (signal: AbortSignal) => Promise<string | null>;
  generateTitle?: (
    messages: readonly AutoTitleMessage[],
    titleSettings: AutoTitleSettingsValues,
    backendSettings: NextPromptSettingsValues,
    signal: AbortSignal,
    now: Date,
    paseoInstructions?: string | null,
  ) => Promise<string>;
  applyTitle?: (agentId: string, title: string, signal: AbortSignal) => Promise<void>;
  applyWorkspaceTitle?: (workspaceId: string, title: string, signal: AbortSignal) => Promise<void>;
  debounceMs?: number;
  retryDelays?: readonly number[];
  now?: () => Date;
};

function shortId(id: string | null | undefined): string | null {
  return id?.slice(0, 8) ?? null;
}

function trace(fields: Record<string, string | number | boolean | null | undefined>): void {
  console.info("[auto-title]", JSON.stringify(fields));
}

function readMetadataFlag(metadata: Readonly<Record<string, unknown>> | null | undefined, key: string): boolean {
  if (!metadata || !Object.hasOwn(metadata, key)) return false;
  const value = metadata[key];
  return value === true || (typeof value === "string" && value.trim().length > 0);
}

function readMetadataString(metadata: Readonly<Record<string, unknown>> | null | undefined, key: string): string | null {
  if (!metadata || !Object.hasOwn(metadata, key)) return null;
  const value = metadata[key];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function isSoleUnarchivedAgentInWorkspace(
  paseo: PluginHandlerContext["paseo"],
  workspaceId: string,
  agentId: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (typeof paseo.agents.list !== "function") return false;
  const cursors = new Set<string>();
  let cursor: string | undefined;
  try {
    for (;;) {
      signal.throwIfAborted();
      const page = await withAbort(
        paseo.agents.list({
          filter: { includeArchived: false, includeInternal: true, includeBackground: false },
          page: { limit: 100, cursor },
        }),
        signal,
      );
      for (const { agent } of page.entries) {
        if (agent.workspaceId === workspaceId && !agent.archivedAt && agent.id !== agentId) {
          return false;
        }
      }
      if (!page.pageInfo.hasMore) return true;
      const next = page.pageInfo.nextCursor;
      if (!next || cursors.has(next)) return false;
      cursors.add(next);
      cursor = next;
    }
  } catch {
    return false;
  }
}

function hasExcludedLabel(labels: Readonly<Record<string, string>> | null | undefined): boolean {
  if (!labels) return false;
  return EXCLUDED_LABELS.some((label) => Object.hasOwn(labels, label));
}

function readHookAgentLabels(agent: unknown): Readonly<Record<string, string>> | undefined {
  if (typeof agent !== "object" || agent === null || !("labels" in agent)) return undefined;
  const candidate = (agent as { labels?: unknown }).labels;
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) return undefined;
  return candidate as Readonly<Record<string, string>>;
}

function isHookAgentInternal(agent: unknown): boolean {
  return typeof agent === "object" && agent !== null && "internal" in agent && Boolean((agent as { internal?: unknown }).internal);
}

export function registerAutoTitle(
  server: PluginServerContext,
  options: RegisterAutoTitleOptions = {},
) {
  const settings = server.registerSettings(autoTitleSettings);
  const readBackendSettings = options.readBackendSettings ?? (async () => DEFAULT_NEXT_PROMPT_SETTINGS);
  const readPaseoInstructionsImpl = options.readPaseoInstructions ?? readPaseoMetadataInstructions;
  const generateTitleImpl = options.generateTitle ?? generateAutoAgentTitle;
  const applyTitleImpl = options.applyTitle ?? applyAgentTitleViaCli;
  const applyWorkspaceTitleImpl = options.applyWorkspaceTitle ?? applyWorkspaceTitleViaCli;
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const now = options.now ?? (() => new Date());

  const retryDelays = options.retryDelays ?? [5_000, 30_000, 120_000];
  const pending = new Map<string, { generated: string; original: string | null; attempts: number }>();
  const completedAgents = new Set<string>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const inflight = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  let disposed = false;

  function cancelAgent(agentId: string): void {
    pending.delete(agentId);
    const timer = timers.get(agentId);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.delete(agentId);
    }
    const job = inflight.get(agentId);
    if (job) {
      inflight.delete(agentId);
      job.controller.abort();
    }
  }

  async function syncBotWorkspaceTitle(
    paseo: PluginHandlerContext["paseo"],
    agent: { id: string; workspaceId?: string | null; metadata?: Readonly<Record<string, unknown>> | null },
    title: string,
    signal: AbortSignal,
  ): Promise<void> {
    const botId = readMetadataString(agent.metadata, BOT_ID_METADATA_KEY);
    const workspaceId = agent.workspaceId?.trim();
    if (!botId || !workspaceId || !paseo.workspaces || typeof paseo.workspaces.ref !== "function") return;
    try {
      const workspace = await withAbort(paseo.workspaces.ref(workspaceId).refresh(), signal).catch(() => null);
      if (!workspace || workspace.background || workspace.metadata?.[BOT_BACKGROUND_METADATA_KEY] != null ||
          readMetadataString(workspace.metadata, BOT_ID_METADATA_KEY) !== botId) return;
      const topic = readMetadataString(workspace.metadata, BOT_TOPIC_WORKSPACE_METADATA_KEY);
      if (topic && topic !== agent.id && !topic.startsWith(agent.id + ":")) return;
      const isDedicatedTopic = Boolean(topic);
      if (!isDedicatedTopic) {
        const sole = await isSoleUnarchivedAgentInWorkspace(paseo, workspaceId, agent.id, signal);
        if (!sole) return;
      }
      signal.throwIfAborted();
      const ref = paseo.workspaces.ref(workspaceId);
      if (!options.applyWorkspaceTitle && typeof ref.setTitle === "function") {
        await withAbort(ref.setTitle(title), signal);
      } else {
        await applyWorkspaceTitleImpl(workspaceId, title, signal);
      }
    } catch (error) {
      if (signal.aborted) return;
      trace({ event: "workspace-write-failed", agent: shortId(agent.id) });
    }
  }

  async function markTitledMetadata(
    paseo: PluginHandlerContext["paseo"],
    agentId: string,
    title: string,
  ): Promise<void> {
    completedAgents.add(agentId);
    try {
      const handle = paseo.agents.ref(agentId);
      if (typeof handle.setMetadata === "function") {
        await handle.setMetadata({ [AUTO_TITLE_DONE_METADATA_KEY]: title });
      }
    } catch {
      return;
    }
  }

  async function resolvePaseoInstructions(
    titleSettings: AutoTitleSettingsValues,
    signal: AbortSignal,
  ): Promise<string | null> {
    if (titleSettings.namingMode !== "paseo") return null;
    try {
      const instructions = await withAbort(readPaseoInstructionsImpl(signal), signal);
      signal.throwIfAborted();
      const trimmed = instructions?.trim() ?? "";
      return trimmed.length > 0 ? trimmed : null;
    } catch {
      signal.throwIfAborted();
      return null;
    }
  }

  function schedule(agentId: string, turnId: string | null, paseo: PluginHandlerContext["paseo"], delay: number) {
    clearTimeout(timers.get(agentId));
    timers.set(agentId, setTimeout(() => {
      timers.delete(agentId);
      if (disposed || completedAgents.has(agentId) || inflight.has(agentId)) return;
      const controller = new AbortController();
      const promise = Promise.resolve()
        .then(() => runAutomatic(agentId, turnId, paseo, controller.signal))
        .finally(() => {
          if (inflight.get(agentId)?.controller === controller) inflight.delete(agentId);
        });
      inflight.set(agentId, { controller, promise });
    }, delay));
  }

  async function runAutomatic(
    agentId: string,
    turnId: string | null,
    paseo: PluginHandlerContext["paseo"],
    signal: AbortSignal,
  ): Promise<void> {
    const tag = shortId(agentId);
    try {
      signal.throwIfAborted();
      if (completedAgents.has(agentId)) return;

      const state = await withAbort(settings.read(), signal);
      signal.throwIfAborted();
      if (state.status !== "ready" || !state.values.enabled) return;

      const recent = await readRecentConversation(paseo, agentId, signal, turnId ?? undefined);
      signal.throwIfAborted();
      if (!recent || !recent.latestTurnHasAssistant) return;

      const snapshot = recent.agent;
      const hasParent =
        snapshot !== null &&
        snapshot !== undefined &&
        "parentAgentId" in snapshot &&
        Boolean(snapshot.parentAgentId);
      if (
        !snapshot ||
        snapshot.archivedAt ||
        snapshot.status === "closed" ||
        snapshot.background ||
        snapshot.internal ||
        hasParent
      ) {
        return;
      }
      if (hasExcludedLabel(snapshot.labels)) {
        completedAgents.add(agentId);
        return;
      }
      if (
        readMetadataFlag(snapshot.metadata, AUTO_TITLE_EXPLICIT_METADATA_KEY) ||
        readMetadataFlag(snapshot.metadata, AUTO_TITLE_DONE_METADATA_KEY)
      ) {
        completedAgents.add(agentId);
        return;
      }

      const firstUserText = recent.messages.find((message) => message.role === "user")?.text ?? null;
      if (!firstUserText) return;

      const bot = readMetadataString(snapshot.metadata, BOT_ID_METADATA_KEY);
      const previous = pending.get(agentId);
      const original = snapshot.title ?? null;
      const saved = bot ? pendingBotTitle(original, snapshot.metadata) : undefined;
      const cached = previous?.original === original ? previous.generated : saved;
      if ((previous && previous.original !== original) || (!cached && !isDefaultDerivedAgentTitle(snapshot.title, firstUserText))) {
        pending.delete(agentId);
        completedAgents.add(agentId);
        trace({ event: "skip", agent: tag, reason: "custom-or-formatted" });
        return;
      }

      let generated = cached;
      if (!generated) {
        const backendSettings = await withAbort(readBackendSettings(), signal);
        signal.throwIfAborted();
        const paseoInstructions = await resolvePaseoInstructions(state.values, signal);
        signal.throwIfAborted();
        generated = await generateTitleImpl(
          recent.messages,
          state.values,
          backendSettings,
          signal,
          now(),
          paseoInstructions,
        );
        signal.throwIfAborted();
      }
      const refreshed = await withAbort(paseo.agents.ref(agentId).refresh(), signal).catch(() => null);
      signal.throwIfAborted();
      const latestAgent = refreshed?.agent;
      if (!latestAgent) return;
      if (
        latestAgent.archivedAt ||
        latestAgent.status === "closed" ||
        readMetadataFlag(latestAgent.metadata, AUTO_TITLE_EXPLICIT_METADATA_KEY) ||
        readMetadataFlag(latestAgent.metadata, AUTO_TITLE_DONE_METADATA_KEY) ||
        (latestAgent.title ?? null) !== original || latestAgent.background || latestAgent.internal ||
        hasExcludedLabel(latestAgent.labels) || readMetadataString(latestAgent.metadata, BOT_ID_METADATA_KEY) !== bot
      ) {
        completedAgents.add(agentId);
        trace({ event: "skip", agent: tag, reason: "changed-during-inference" });
        return;
      }

      try {
        await applyTitleImpl(agentId, generated, signal);
      } catch (error) {
        if (signal.aborted || !bot || !(error instanceof Error) ||
            !/DAEMON_UNREACHABLE|ECONNREFUSED|ENOENT|ETIMEDOUT/.test(error.message)) throw error;
        const attempts = previous?.attempts ?? 0;
        pending.set(agentId, { generated, original, attempts: attempts + 1 });
        if (pending.size > 100) pending.delete(pending.keys().next().value!);
        if (!saved && !previous) {
          const ref = paseo.agents.ref(agentId);
          if (typeof ref.setMetadata === "function" && (!original || (original.length <= 512 && redactSecrets(original) === original))) {
            await ref.setMetadata({ [AUTO_TITLE_PENDING_KEY]: { original, generated } }).catch(() => {});
          }
          await syncBotWorkspaceTitle(paseo, latestAgent, generated, signal);
        }
        if (!disposed && !signal.aborted && attempts < retryDelays.length) {
          schedule(agentId, null, paseo, retryDelays[attempts]);
        }
        trace({ event: "write-deferred", agent: tag, attempt: attempts + 1 });
        return;
      }
      signal.throwIfAborted();
      pending.delete(agentId);
      if (saved || previous) await paseo.agents.ref(agentId).setMetadata?.({ [AUTO_TITLE_PENDING_KEY]: null }).catch(() => {});
      await markTitledMetadata(paseo, agentId, generated);
      if (!saved && !previous) await syncBotWorkspaceTitle(paseo, latestAgent, generated, signal);
      trace({ event: "applied", agent: tag, length: generated.length });
    } catch (error) {
      if (signal.aborted) return;
      trace({ event: "failed", agent: tag });
    }
  }

  async function runManualRename(
    agentId: string,
    explicitTitle: string | undefined,
    { paseo }: PluginHandlerContext,
  ): Promise<RenameResult> {
    cancelAgent(agentId);
    const controller = new AbortController();
    const signal = controller.signal;
    const task = (async (): Promise<RenameResult> => {
      try {
        signal.throwIfAborted();
        const direct = sanitizeAutoTitleText(redactSecrets(explicitTitle ?? "")).slice(0, MANUAL_TITLE_MAX_LENGTH);
        if (direct) {
          await applyTitleImpl(agentId, direct, signal);
          await markTitledMetadata(paseo, agentId, direct);
          const refreshed = await withAbort(paseo.agents.ref(agentId).refresh(), signal).catch(() => null);
          if (refreshed?.agent) await syncBotWorkspaceTitle(paseo, refreshed.agent, direct, signal);
          return { ok: true, title: direct, error: null };
        }

        const state = await withAbort(settings.read(), signal);
        if (state.status !== "ready") {
          throw new PredictionError("会话自动命名设置无效，请先检查设置页。");
        }
        const recent = await readRecentConversation(paseo, agentId, signal);
        if (!recent || recent.messages.length === 0) {
          throw new PredictionError("当前会话暂无对话内容，请先发送一条消息或直接传入自定义标题。");
        }
        const backendSettings = await withAbort(readBackendSettings(), signal);
        const paseoInstructions = await resolvePaseoInstructions(state.values, signal);
        const generated = await generateTitleImpl(
          recent.messages,
          state.values,
          backendSettings,
          signal,
          now(),
          paseoInstructions,
        );
        await applyTitleImpl(agentId, generated, signal);
        await markTitledMetadata(paseo, agentId, generated);
        if (recent.agent) await syncBotWorkspaceTitle(paseo, recent.agent, generated, signal);
        return { ok: true, title: generated, error: null };
      } catch (error) {
        const message = error instanceof PredictionError
          ? error.message
          : error instanceof Error && error.message.trim().length > 0
            ? error.message
            : "重命名会话失败。";
        return { ok: false, title: null, error: message };
      }
    })();
    const tracked = task.then(() => undefined).finally(() => {
      if (inflight.get(agentId)?.controller === controller) {
        inflight.delete(agentId);
      }
    });
    inflight.set(agentId, { controller, promise: tracked });
    return task;
  }

  server.handle(renameAgentTitleRpc, ({ agentId, title }, context) => runManualRename(agentId, title, context));
  server.handle(readPaseoTitlePromptRpc, async () => {
    const signal = new AbortController().signal;
    try {
      const instructions = await withAbort(readPaseoInstructionsImpl(signal), signal);
      const trimmed = instructions?.trim() ?? "";
      return {
        available: trimmed.length > 0,
        instructions: trimmed.length > 0 ? trimmed : null,
      };
    } catch {
      return { available: false, instructions: null };
    }
  });

  const removeHooks = [
    server.addHook("agent.create.before", async ({ request }) => {
      const explicitTitle = sanitizeAutoTitleText(request.config.title ?? "");
      if (!explicitTitle) return undefined;
      return {
        ...request,
        metadata: {
          ...(request.metadata ?? {}),
          [AUTO_TITLE_EXPLICIT_METADATA_KEY]: true,
        },
      };
    }),
    server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, context) => {
      if (disposed || outcome.kind !== "completed") return;
      if (agent.background || isHookAgentInternal(agent) || agent.parentAgentId) return;
      if (hasExcludedLabel(readHookAgentLabels(agent))) {
        completedAgents.add(agent.id);
        return;
      }
      if (completedAgents.has(agent.id)) return;
      if (
        readMetadataFlag(agent.metadata, AUTO_TITLE_EXPLICIT_METADATA_KEY) ||
        readMetadataFlag(agent.metadata, AUTO_TITLE_DONE_METADATA_KEY)
      ) {
        completedAgents.add(agent.id);
        return;
      }
      if (inflight.has(agent.id)) return;

      schedule(agent.id, turnId, backgroundPaseo(server, context), debounceMs);
    }),
    server.addHook("agent.archive.after", async ({ agent }) => {
      cancelAgent(agent.id);
      completedAgents.delete(agent.id);
    }),
    server.addHook("agent.close.after", async ({ agent }) => {
      cancelAgent(agent.id);
    }),
  ];

  return async () => {
    disposed = true;
    for (const removeHook of removeHooks) removeHook();
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    const jobs = [...inflight.values()];
    inflight.clear();
    for (const { controller } of jobs) controller.abort();
    await Promise.allSettled(jobs.map(({ promise }) => promise));
    pending.clear();
    completedAgents.clear();
  };
}
