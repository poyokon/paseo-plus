import { isLocalCheck, localChecksFor, type LocalChecks } from "../factory/local-checks";
import { isDeepStrictEqual } from "node:util";
import type { PluginHookContext, PluginHookEvents, PluginServerContext } from "@getpaseo/plugin/server";
import { autoReviewSettings, readReviews, type ReviewRecord } from "../../shared/auto-review";
import { withAbort } from "../next-prompt/predictor";
import { collectContext, injection } from "./context";
import { authorizedShape, explicitProhibition, onceActions, operationFor, restriction, sensitive, type Operation } from "./policy";
import { localProof, publicationTarget } from "./repository";
import { assessment, verdict, type Reviewer } from "./reviewer";
import { guardianBackend } from "./guardian";

type Event = PluginHookEvents["agent.permission.before"];
type Handle = ReturnType<PluginHookContext["paseo"]["agents"]["ref"]>;
type Resolution = PluginHookEvents["agent.permission.after"]["resolution"];
type Job = { request: string; controller: AbortController; confirm?: (resolution: Resolution) => void };
type Session = { number: number; turn: number; id: string; denied: boolean[]; seen: Set<string>; uncertain: boolean };

async function trustedWorkspace(paseo: PluginHookContext["paseo"], id: string, cwd: string, signal: AbortSignal) {
  const workspace = await withAbort(paseo.workspaces.ref(id).refresh(), signal);
  return workspace && workspace.id === id && !workspace.internal && !workspace.background &&
    (workspace.workspaceDirectory ?? workspace.projectRootPath) === cwd &&
    !workspace.archivingAt && (!workspace.setupStatus || workspace.setupStatus === "completed") &&
    !("untrusted" in workspace && workspace.untrusted);
}

async function currentTurn(handle: Handle, { agent, request }: Event, signal: AbortSignal, checks?: LocalChecks) {
  const snapshot = (await withAbort(handle.refresh(), signal))?.agent;
  const turnId = snapshot?.activeTurn?.turnId;
  if (!snapshot || snapshot.id !== agent.id || snapshot.provider !== "antigravity" ||
      snapshot.currentModeId !== "auto" || !/^gemini-[\w.-]+$/i.test(snapshot.model ?? "") ||
      snapshot.cwd !== agent.cwd || snapshot.workspaceId !== agent.workspaceId ||
      Boolean(snapshot.background) !== Boolean(checks) || snapshot.internal || snapshot.archivedAt || snapshot.status !== "running" ||
      ("parentAgentId" in snapshot && snapshot.parentAgentId) ||
      !turnId || snapshot.pendingPermissions.filter((item) => item.id === request.id).length !== 1 ||
      !snapshot.pendingPermissions.some((item) => isDeepStrictEqual(item, request)) ||
      ["paseo.schedule-id", "paseo.schedule-run", "paseo.parent-agent-id"].some((key) => Object.hasOwn(snapshot.labels, key))) {
    return null;
  }
  return { turnId, model: snapshot.model };
}

async function contextFor(handle: Handle, turn: string, operation: Operation, cwd: string, signal: AbortSignal, checks?: LocalChecks) {
  const page = await withAbort(handle.timeline.refetch({ direction: "tail", limit: 64, wholeTurns: true }), signal);
  return collectContext(page.entries, turn, operation, cwd, checks);
}

function limited({ denied }: Session) {
  return (denied.length >= 3 && denied.slice(-3).every(Boolean)) || denied.filter(Boolean).length >= 10;
}

export function registerAutoReview(
  server: PluginServerContext, review?: Reviewer, timeoutMs = 18_000, backend = guardianBackend(),
) {
  const settings = server.registerSettings(autoReviewSettings);
  const active = new Map<string, Job>();
  const sessions = new Map<string, Session>();
  const records: ReviewRecord[] = [];
  server.handle(readReviews, () => records.slice());
  let sequence = 0;
  let closed = false;

  function cancel(agentId?: string) {
    backend.close(agentId);
    for (const [id, job] of active) if (!agentId || id === agentId) job.controller.abort();
  }

  function forget(id: string) {
    cancel(id);
    sessions.delete(id);
  }

  async function handlePermission(incoming: Event, { paseo, signal: hostSignal }: PluginHookContext) {
    const checks = incoming.agent.background ? localChecksFor(incoming.agent.id) : undefined;
    if (incoming.agent.background && (!checks || checks.workspaceId !== incoming.agent.workspaceId ||
        checks.cwd !== incoming.agent.cwd || restriction(checks.requirement))) return;
    const done = reviewPermission(incoming, { paseo, signal: hostSignal }, checks);
    if (!checks) return done;
    const pending = { id: incoming.request.id, done };
    checks.pending = pending;
    try { await done; } finally { if (checks.pending === pending) checks.pending = undefined; }
  }

  async function reviewPermission(incoming: Event, { paseo, signal: hostSignal }: Pick<PluginHookContext, "paseo" | "signal">, checks?: LocalChecks) {
    const event = structuredClone(incoming);
    const { agent, request } = event;
    if (closed || hostSignal.aborted || agent.provider !== "antigravity" ||
        agent.parentAgentId || !agent.workspaceId || !agent.cwd || agent.cwd.length > 1024 || sensitive(agent.cwd, false) || injection.test(agent.cwd)) return;
    const job: Job = { controller: new AbortController(), request: request.id };
    const existing = active.get(agent.id);
    if (existing?.request === request.id) return;
    const busy = !!existing || active.size >= 4;
    if (!busy) active.set(agent.id, job);
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([job.controller.signal, hostSignal, timeout]);
    let record: ReviewRecord | undefined;
    let state: Session | undefined;
    let reviewed = false;
    try {
      const start = await withAbort(settings.read(), signal);
      if (closed || start.status !== "ready" || !start.values.enabled) return;
      const { revision } = start;
      const values = structuredClone(start.values);
      const handle = paseo.agents.ref(agent.id);
      const turn = await currentTurn(handle, event, signal, checks);
      if (!turn || closed || signal.aborted) return;
      state = sessions.get(agent.id);
      if (!state) {
        if (sessions.size >= 256) return;
        state = { number: ++sequence, turn: 0, id: "", denied: [], seen: new Set(), uncertain: false };
        sessions.set(agent.id, state);
      }
      if (busy && state.id !== turn.turnId) return;
      if (state.id !== turn.turnId) {
        state.id = turn.turnId;
        state.turn++;
        state.denied = [];
        state.seen.clear();
        state.uncertain = false;
      }
      if (state.seen.has(request.id) || state.seen.size >= 512) return;
      state.seen.add(request.id);
      const operation = operationFor(event.request, agent.cwd);
      const actions = onceActions(event.request);
      record = { time: Date.now(), session: state.number, turn: state.turn, decision: "manual",
        risk: "unknown", kind: operation?.kind ?? "other", reason: "unsupported" };
      if (busy) { record.reason = "busy"; return; }
      if (state.uncertain) { record.reason = "pending"; return; }
      if (limited(state)) { record.reason = "limit"; return; }
      if (!operation || !actions || ("command" in operation && injection.test(operation.command))) return;
      record.reason = "context";
      const context = await contextFor(handle, turn.turnId, operation, agent.cwd, signal, checks);
      if (!context) return;
      const instruction = context.messages.at(-1)!.text;
      const task = context.messages[0].text;
      if (checks) {
        if ((operation.kind !== "inspect" && operation.kind !== "test") || operation.outsideSandbox ||
            !isLocalCheck(operation.command) || localChecksFor(agent.id) !== checks) return;
      } else if (!authorizedShape(task, operation)) return;
      const prohibited = explicitProhibition(task, operation);
      if (prohibited && context.messages.length !== 1) return;
      record.reason = "target";
      if (!await trustedWorkspace(paseo, agent.workspaceId, agent.cwd, signal)) return;
      const target = await withAbort(publicationTarget(operation, agent.cwd, signal), signal);
      if (!target && (operation.kind === "push" || operation.kind === "pr")) return;
      if (target && !authorizedShape(task, operation, target.defaultRef)) return;
      if (target && context.tools.some(({ scope, check, value }) => scope === "workspace" &&
        ((check === "branch" && value !== target.branch) || (check === "revision" && value !== target.head)))) return;
      const proof = await withAbort(localProof(operation, agent.cwd, signal), signal);
      const evidence = {
        instruction: checks && "command" in operation
          ? instruction + "\n用户在启动本轮工厂时授权的本地检查包含单条命令 " + operation.command
          : instruction, cwd: agent.cwd, operation, target,
        ...(context.messages.length > 1 && { priorInstructions: context.messages.slice(0, -1).map((m) => m.text) }),
        ...(context.tools.length && { untrustedChecks: context.tools }),
        ...(proof && { local: { directory: proof.directory, size: proof.size } }),
      };
      signal.throwIfAborted();
      record.reason = "error";
      record.turns = context.messages.length;
      record.checks = context.tools.length;
      record.unverifiedChecks = context.tools.filter((fact) => fact.scope === "unverified").length;
      record.verified = target ? "git" : proof ? "file" : "workspace";
      reviewed = true;
      const result = assessment.safeParse(await withAbort(review ? review(evidence, values, signal)
        : backend.review(agent.id, turn.turnId, evidence, values, signal, record), signal));
      if (!result.success) return;
      const { risk, authorization } = result.data;
      record.risk = risk;
      const decision = verdict(result.data, operation);
      record.reason = risk === "high" ? "risk" : "unclear";
      const nativeDenial = decision === "deny" && record.backend === "guardian";
      if (decision === "manual" || (!nativeDenial && (decision === "deny") !== prohibited)) return;
      record.reason = "changed";
      if (target && !isDeepStrictEqual(target, await withAbort(publicationTarget(operation, agent.cwd, signal), signal))) return;
      if (!isDeepStrictEqual(proof, await withAbort(localProof(operation, agent.cwd, signal), signal))) return;
      if (!await trustedWorkspace(paseo, agent.workspaceId, agent.cwd, signal)) return;
      if (!isDeepStrictEqual(context, await contextFor(handle, turn.turnId, operation, agent.cwd, signal, checks))) return;
      const latest = await withAbort(settings.read(), signal);
      if (latest.status !== "ready" || latest.revision !== revision || !isDeepStrictEqual(latest.values, values)) return;
      if (!isDeepStrictEqual(turn, await currentTurn(handle, event, signal, checks))) return;
      signal.throwIfAborted();
      if (closed || !isDeepStrictEqual(incoming, event) || state.id !== turn.turnId || limited(state)) return;
      if (checks && localChecksFor(agent.id) !== checks) return;
      const received = new Promise<Resolution>((resolve) => { job.confirm = resolve; });
      record.reason = "unknown";
      const response: Resolution = decision === "allow"
        ? { behavior: decision, selectedActionId: actions.allow }
        : { behavior: decision, selectedActionId: actions.deny,
          message: (nativeDenial ? "Guardian denied this operation." : "User explicitly prohibited this command.") +
            " Do not retry or bypass. Use a materially safer alternative or stop and ask the user." };
      await withAbort(handle.respondToPermission({ requestId: request.id, response }), signal);
      const resolution = await withAbort(received, signal);
      if (resolution.behavior !== decision || resolution.selectedActionId !== response.selectedActionId ||
          ("updatedPermissions" in resolution && resolution.updatedPermissions?.length) ||
          ("updatedInput" in resolution && resolution.updatedInput)) {
        record.reason = "canceled";
        return;
      }
      record.decision = decision;
      record.reason = nativeDenial ? "rejected" : authorization;
    } catch {
      if (record && !job.confirm) {
        if (timeout.aborted) record.reason = "timeout";
        else if (signal.aborted) record.reason = "canceled";
        else if (record.reason !== "target") record.reason = "error";
      }
    } finally {
      if (!busy) active.delete(agent.id);
      if (!closed && record && state) {
        if (reviewed && state.turn === record.turn) {
          if (record.reason === "unknown") state.uncertain = true;
          state.denied.push(record.decision === "deny");
          if (state.denied.length > 50) state.denied.shift();
        }
        records.unshift({ ...record, time: Date.now() });
        if (records.length > 50) records.pop();
      }
    }
  }

  const stops = [
    server.addHook("agent.permission.before", handlePermission),
    server.addHook("agent.permission.after", async ({ agent, requestId, resolution }) => {
      const job = active.get(agent.id);
      if (job?.request !== requestId) return;
      if (job.confirm && resolution) job.confirm(resolution);
      else job.controller.abort();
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
    records.length = 0;
    await Promise.all(stops.map((stop) => stop()));
  };
}
