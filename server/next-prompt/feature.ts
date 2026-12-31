import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  DEFAULT_NEXT_PROMPT_SETTINGS,
  dismissNextPromptRpc,
  nextPromptSettings,
  nextPromptSubscription,
  PENDING_ELIGIBLE_TTL_MS,
  refreshNextPromptRpc,
  type NextPromptSettingsValues,
} from "../../shared/next-prompt";
import type { AgentSuggestionState, NextPromptEvent } from "../../shared/next-prompt";
import { type GitRemote, hasActiveChildAgent, PredictionError, predictNextPrompts, readRecentConversation, redactSecrets, withAbort } from "./predictor";
import { backgroundPaseo } from "../background-paseo";
import { SuggestionStore } from "./store";

type RefreshResult = RpcOutput<typeof refreshNextPromptRpc>;
type AutomaticPrediction = { source: "hook" | "rpc"; turnId: string | null };
type PredictionTarget = {
  agentId: string;
  workspaceId?: string | null;
  automatic?: AutomaticPrediction;
};

const EXCLUDED_LABELS = [
  "paseo.parent-agent-id",
  "paseo.parent-server-id",
  "paseo-team-manager.role",
  "paseo-plus.factory-run",
  "paseo.schedule-id",
  "paseo.schedule-run",
  "observatory.role",
];
const AUTO_DEBOUNCE_MS = 1_500;
const GIT_PROBE_TIMEOUT_MS = 750;
const execFileAsync = promisify(execFile);
const CANCELED = { ok: false, error: null } satisfies RefreshResult;
type SkipReason = "low-adoption" | "has-choices" | "bot-schedule" | "factory-notification" | "settings-invalid" | "settings-disabled" | "no-recent" | "agent-ineligible" | "agent-busy"
  | "excluded-label" | "background-work" | "active-child" | "no-assistant-reply" | "canceled" | "preflight-error";

function trace(fields: Record<string, string | number | boolean | null | undefined>): void {
  console.info("[next-prompt]", JSON.stringify(fields));
}

function shortId(id: string | null | undefined): string | null {
  return id?.slice(0, 8) ?? null;
}

function failureSummary(failure: unknown, apiKey = ""): string {
  const message = failure instanceof Error ? failure.message
    : typeof failure === "string" ? failure : "Unknown prediction failure";
  const safe = redactSecrets(apiKey ? message.replaceAll(apiKey, "[REDACTED]") : message);
  return safe.split(/[\r\n]/, 1)[0]
    .replace(/\b(?:authorization|cookie)["']?\s*[:=].*$/i, "[REDACTED]")
    .replace(/https?:\/\/\S+/gi, "[URL]").trim().slice(0, 300)
    || "Unknown prediction failure";
}

function modelForLog(model: string, apiKey: string): string {
  const key = apiKey.trim();
  if ((key && model.includes(key)) || !/^[\w][\w.:/-]*$/.test(model) || redactSecrets(model) !== model) return "[redacted]";
  return model;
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

async function probeGitRemote(
  paseo: PluginHandlerContext["paseo"], workspaceId: string | null, signal: AbortSignal,
): Promise<GitRemote> {
  if (!workspaceId || !paseo.workspaces) return "unknown";
  const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(GIT_PROBE_TIMEOUT_MS)]);
  try {
    const workspace = await withAbort(paseo.workspaces.ref(workspaceId).refresh(), probeSignal);
    const cwd = workspace?.workspaceDirectory;
    if (!cwd || !isAbsolute(cwd)) return "unknown";
    probeSignal.throwIfAborted();
    const { stdout } = await execFileAsync("git", ["remote"], {
      cwd, signal: probeSignal, killSignal: "SIGKILL", maxBuffer: 16 * 1024, windowsHide: true,
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, SystemRoot: process.env.SystemRoot,
        GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0",
      },
    });
    return stdout.trim() ? "configured" : "none";
  } catch {
    signal.throwIfAborted();
    return "unknown";
  }
}

export function registerNextPrompt(
  server: PluginServerContext,
  options?: { onSettingsReader?: (read: (strict?: boolean) => Promise<NextPromptSettingsValues>) => void },
) {
  const settings = server.registerSettings(nextPromptSettings);
  options?.onSettingsReader?.(async (strict) => {
    const state = await settings.read();
    if (strict && state.status !== "ready") throw new PredictionError("Next Prompt settings unavailable");
    return state.status === "ready" ? state.values : DEFAULT_NEXT_PROMPT_SETTINGS;
  });
  const pending = new Map<string, {
    automatic?: AutomaticPrediction;
    controller: AbortController;
    result: Promise<RefreshResult>;
  }>();
  const automaticTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const stopSubscriptions = new Set<() => void>();
  const tickets = new Map<string, { turnId: string | null; expiresAt: number }>();
  const adoptionSamples = new Map<string, { turnId: string; prompts: string[] }>();
  const predictionHistory = new Map<string, { misses: number; resumeAt: number }>();
  const coolingDown = (id: string) => (predictionHistory.get(id)?.resumeAt ?? 0) > Date.now();
  let resolved = 0;
  let accepted = 0;
  let cachedAutoPredict: boolean | null = null;
  let stopSettings: (() => void) | undefined;
  if (typeof settings.subscribe === "function") {
    stopSettings = settings.subscribe((state) => {
      if (state.status !== "ready" || !state.values.enabled || !state.values.autoPredictOnTurnEnd) {
        tickets.clear();
        adoptionSamples.clear();
        predictionHistory.clear();
        for (const id of automaticTimers.keys()) cancelAutomaticTimer(id);
        for (const [id, job] of pending) if (job.automatic) store.remove(id);
      }
      cachedAutoPredict = state.status === "ready" ? (state.values.enabled && state.values.autoPredictOnTurnEnd) : false;
    });
    void settings.read().then((state) => {
      if (cachedAutoPredict === null) {
        cachedAutoPredict = state.status === "ready" ? (state.values.enabled && state.values.autoPredictOnTurnEnd) : false;
      }
    }).catch(() => {});
  }
  let disposed = false;

  function cancelAutomaticTimer(agentId: string) {
    const timer = automaticTimers.get(agentId);
    if (timer === undefined) return;
    clearTimeout(timer);
    automaticTimers.delete(agentId);
  }

  const store = new SuggestionStore((agentId) => {
    tickets.delete(agentId);
    adoptionSamples.delete(agentId);
    cancelAutomaticTimer(agentId);
    const job = pending.get(agentId);
    pending.delete(agentId);
    job?.controller.abort();
  });

  async function run(
    { agentId, workspaceId, automatic }: PredictionTarget, paseo: PluginHandlerContext["paseo"], signal: AbortSignal,
  ): Promise<RefreshResult> {
    let eligible = !automatic;
    let apiKey = "";
    const agent = shortId(agentId);
    const source = automatic?.source ?? "manual";
    const skip = (reason: SkipReason) => {
      trace({ event: "skip", agent, source, reason });
      return CANCELED;
    };
    const publish = (
      status: AgentSuggestionState["status"], suggestions: AgentSuggestionState["suggestions"] = [], error: string | null = null,
    ) => store.upsert({ agentId, workspaceId: workspaceId ?? null, status, suggestions, error, updatedAt: new Date().toISOString() });

    try {
      signal.throwIfAborted();
      const state = await withAbort(settings.read(), signal);
      signal.throwIfAborted();
      if (state.status !== "ready") {
        if (automatic) return skip("settings-invalid");
        throw new PredictionError("Next Prompt settings are invalid.");
      }
      apiKey = state.values.apiKey.trim();
      if (automatic && (!state.values.enabled || !state.values.autoPredictOnTurnEnd)) return skip("settings-disabled");

      if (automatic && coolingDown(agentId)) return skip("low-adoption");
      if (automatic?.source === "hook" && state.values.onlyPredictFocusedAgent) {
        tickets.delete(agentId);
        tickets.set(agentId, { turnId: automatic.turnId, expiresAt: Date.now() + PENDING_ELIGIBLE_TTL_MS });
        if (tickets.size > 100) tickets.delete(tickets.keys().next().value!);
        trace({ event: "eligible", agent, turnId: shortId(automatic.turnId), subscribers: store.subscriberCount });
        store.notify({ kind: "eligible", agentId, workspaceId: workspaceId ?? null, turnId: automatic.turnId ?? null });
        return CANCELED;
      }

      const recent = await readRecentConversation(paseo, agentId, signal, automatic?.turnId ?? undefined, (turnId, text) => {
        const sample = adoptionSamples.get(agentId);
        if (!sample || signal.aborted || sample.turnId !== turnId) return;
        adoptionSamples.delete(agentId);
        if (!text || /^(?:\[软件工厂｜|\[paseo-plus:bot-schedule\])/.test(text)) return;
        resolved++;
        const prior = predictionHistory.get(agentId);
        predictionHistory.delete(agentId);
        if (sample.prompts.includes(text)) {
          accepted++;
        } else if (automatic) {
          const misses = (prior?.misses ?? 0) + 1;
          predictionHistory.set(agentId, misses >= 3
            ? { misses: 0, resumeAt: Date.now() + 10 * 60_000 }
            : { misses, resumeAt: 0 });
          if (predictionHistory.size > 100) predictionHistory.delete(predictionHistory.keys().next().value!);
        }
        trace({ event: "adoption", accepted, resolved, percent: Math.round(100 * accepted / resolved) });
      });
      signal.throwIfAborted();
      if (!recent) return skip("no-recent");

      const snapshot = recent.agent;
      if (automatic) {
        const latest = recent.messages.findLast(message => message.role === "user");
        if (coolingDown(agentId)) return skip("low-adoption");
        if (recent.hasChoices) return skip("has-choices");
        if (latest?.text.startsWith("[paseo-plus:bot-schedule]")) return skip("bot-schedule");
        if (latest?.text.startsWith("[软件工厂｜")) return skip("factory-notification");
        if (!snapshot || snapshot.archivedAt || snapshot.status === "closed" || snapshot.background || snapshot.internal) {
          return skip("agent-ineligible");
        }
        if (snapshot.status === "running" || snapshot.status === "initializing" || snapshot.activeTurn) return skip("agent-busy");
        if (hasExcludedLabel(snapshot.labels)) return skip("excluded-label");
        if ((snapshot.backgroundWork?.count ?? 0) > 0) return skip("background-work");
        if (await hasActiveChildAgent(paseo, agentId, signal)) return skip("active-child");
        signal.throwIfAborted();
        if (!recent.latestTurnHasAssistant) return skip("no-assistant-reply");
      }

      if (workspaceId === undefined) workspaceId = snapshot?.workspaceId ?? null;
      eligible = true;
      publish("loading");
      trace({ event: "predict.start", agent, backend: state.values.backend, model: modelForLog(state.values.model, state.values.apiKey) });
      const started = performance.now();
      const gitRemote = await probeGitRemote(paseo, workspaceId, signal);
      const suggestions = await predictNextPrompts(recent.messages, state.values, signal, { gitRemote });
      signal.throwIfAborted();
      trace({ event: "predict.ready", agent, count: suggestions.length, ms: Math.round(performance.now() - started) });
      publish("ready", suggestions);
      return { ok: true, error: null };
    } catch (failure) {
      if (signal.aborted) return skip("canceled");
      const error = failure instanceof PredictionError ? failure.message : "Could not generate next prompt suggestions.";
      console.warn("[Next Prompt] Prediction failed", JSON.stringify({ agent, error: failureSummary(failure, apiKey) }));
      if (!eligible) return skip("preflight-error");
      publish("error", [], error);
      return { ok: false, error };
    }
  }

  function refresh(target: PredictionTarget, paseo: PluginHandlerContext["paseo"]): Promise<RefreshResult> {
    if (disposed) return Promise.resolve(CANCELED);
    if (!target.automatic) {
      predictionHistory.delete(target.agentId);
      tickets.delete(target.agentId);
      cancelAutomaticTimer(target.agentId);
    }
    const existing = pending.get(target.agentId);
    if (existing) {
      if (target.automatic?.source === "hook") return existing.result;
      if (target.automatic) {
        if (existing.automatic?.source === "rpc" && existing.automatic.turnId === target.automatic.turnId) {
          return existing.result;
        }
        return existing.result.then(() => existing.controller.signal.aborted ? CANCELED : refresh(target, paseo));
      }
      return existing.result.then((result) => result === CANCELED && !existing.controller.signal.aborted
        ? refresh(target, paseo)
        : result);
    }

    const controller = new AbortController();
    const result = Promise.resolve().then(() => run(target, paseo, controller.signal)).finally(() => {
      if (pending.get(target.agentId)?.controller === controller) pending.delete(target.agentId);
    });
    pending.set(target.agentId, { automatic: target.automatic, controller, result });
    return result;
  }

  server.handle(nextPromptSubscription, (_input, { push, signal }) => {
    if (signal.aborted || disposed) return;
    let stopped = false;
    let queue = Promise.resolve();
    const send = (event: NextPromptEvent) => {
      queue = queue.then(async () => {
        if (!stopped && !signal.aborted && !disposed) await push(event);
      }).catch(stop);
    };
    const unsubscribe = store.subscribe(send);
    function stop() {
      if (stopped) return;
      stopped = true;
      unsubscribe();
      stopSubscriptions.delete(stop);
      signal.removeEventListener("abort", stop);
      trace({ event: "subscription.close", subscribers: store.subscriberCount });
    }
    stopSubscriptions.add(stop);
    signal.addEventListener("abort", stop, { once: true });
    trace({ event: "subscription.open", subscribers: store.subscriberCount });
    send({ kind: "snapshot", items: store.snapshot() });
  });

  server.handle(refreshNextPromptRpc, ({ agentId, workspaceId, auto, turnId, enqueue }, context) => {
    trace({ event: "rpc.refresh", agent: shortId(agentId), auto: Boolean(auto), turnId: shortId(turnId) });
    if (auto && enqueue) {
      const ticket = tickets.get(agentId);
      if (disposed || !ticket || ticket.turnId !== (turnId ?? null) || ticket.expiresAt <= Date.now()) return CANCELED;
      tickets.delete(agentId);
      void refresh({ agentId, workspaceId, automatic: { source: "rpc", turnId: turnId ?? null } }, backgroundPaseo(server, context))
        .catch(failure => trace({ event: "queue.failed", agent: shortId(agentId), error: failureSummary(failure) }));
      return { ok: true, error: null };
    }
    return refresh({
      agentId,
      workspaceId,
      automatic: auto === true ? { source: "rpc", turnId: turnId ?? null } : undefined,
    }, context.paseo);
  });
  server.handle(dismissNextPromptRpc, ({ agentId }) => {
    store.remove(agentId);
    return { ok: true };
  });

  const removeHooks = [
    server.addHook("agent.turn.before", async ({ agent, turnId }) => {
      const previous = store.snapshot().find(item => item.agentId === agent.id);
      store.remove(agent.id);
      if (!turnId || previous?.status !== "ready" || !previous.suggestions.length) return;
      adoptionSamples.set(agent.id, { turnId, prompts: previous.suggestions.map(s => s.prompt.trim()) });
      if (adoptionSamples.size > 50) adoptionSamples.delete(adoptionSamples.keys().next().value!);
    }),
    server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, context) => {
      let skipped: string | undefined;
      if (disposed) skipped = "disposed";
      else if (outcome.kind !== "completed") skipped = "outcome-not-completed";
      else if (agent.background || isHookAgentInternal(agent) || agent.parentAgentId) skipped = "agent-ineligible";
      else if (hasExcludedLabel(readHookAgentLabels(agent))) skipped = "excluded-label";
      else if (coolingDown(agent.id)) skipped = "low-adoption";
      else if (cachedAutoPredict === false) skipped = "settings-disabled";
      trace({ event: "turn.after", agent: shortId(agent.id), outcome: outcome.kind, turnId: shortId(turnId), skipped });
      if (skipped) return;
      tickets.delete(agent.id);
      cancelAutomaticTimer(agent.id);
      const paseo = backgroundPaseo(server, context);
      automaticTimers.set(agent.id, setTimeout(() => {
        automaticTimers.delete(agent.id);
        void refresh({
          agentId: agent.id, workspaceId: agent.workspaceId, automatic: { source: "hook", turnId },
        }, paseo).catch(failure => trace({ event: "queue.failed", agent: shortId(agent.id), error: failureSummary(failure) }));
      }, AUTO_DEBOUNCE_MS));
    }),
    server.addHook("agent.archive.after", async ({ agent }) => { predictionHistory.delete(agent.id); store.remove(agent.id); }),
    server.addHook("agent.close.after", async ({ agent }) => { predictionHistory.delete(agent.id); store.remove(agent.id); }),
  ];

  return async () => {
    disposed = true;
    stopSettings?.();
    for (const removeHook of removeHooks) removeHook();
    for (const timer of automaticTimers.values()) clearTimeout(timer);
    automaticTimers.clear();
    tickets.clear();
    adoptionSamples.clear();
    predictionHistory.clear();
    const jobs = [...pending.values()];
    pending.clear();
    for (const stop of stopSubscriptions) stop();
    store.dispose();
    for (const { controller } of jobs) controller.abort();
    await Promise.allSettled(jobs.map(({ result }) => result));
  };
}
