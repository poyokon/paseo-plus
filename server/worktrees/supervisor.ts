import { backgroundPaseo } from "../background-paseo";
import { TASK_BOT, taskCandidate } from "../../shared/bot-workspaces";
import type { BotRecord } from "../../shared/bots";
import { randomUUID } from "node:crypto";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  BOT_ID_METADATA_KEY, boundBotId, isExcludedBotSession, isUpstreamHelper, isUpstreamRoutine, UPSTREAM_BOT_LABEL,
} from "../../shared/bots";
import {
  isSupervisorSource, SUPERVISOR_AGENT, supervisorSettings, type SupervisorSettings, supervisorTitle, WORKSPACE_SOURCE,
} from "../../shared/supervisor-workspaces";
import { pluginDataFile } from "../data-dir";
import { CREATION_KEY, createGrantStore, fingerprint, type Grant } from "./grants";
import { boundedProbe } from "./cleanup-safety";
import { upstreamOwnerKey } from "../../shared/upstream-bots";
import { inspectTaskCaller, taskCaller, type Upstream, type registerBotCleanup } from "./bot-cleanup";
import type { createWorktreeManager } from "./service";

type Paseo = PluginHandlerContext["paseo"];
type Workspace = Awaited<ReturnType<Paseo["workspaces"]["list"]>>["entries"][number];
type Archive = ReturnType<typeof createWorktreeManager>["archiveSupervisor"];
const NOTICE_KEY = "paseo-plus.supervisorMergeNotice";
type Issued = Omit<Grant, "id" | "proof" | "revision"> & { caller: string; parent: string; branch?: string };

function eligible(workspace: Workspace) {
  return workspace.workspaceKind === "worktree" && workspace.parentWorkspaceId &&
    !workspace.background && !workspace.internal && !workspace.archivingAt &&
    isSupervisorSource(workspace.metadata);
}

function creationSource(metadata: Workspace["metadata"] = {}) {
  if (!taskCandidate(metadata) || [CREATION_KEY, SUPERVISOR_AGENT, TASK_BOT].some(key => Object.hasOwn(metadata, key))) return;
  const quoted = `"${WORKSPACE_SOURCE}"`;
  if (Object.hasOwn(metadata, quoted) && metadata[quoted] !== "supervisor") return;
  if (Object.hasOwn(metadata, WORKSPACE_SOURCE)) return metadata[WORKSPACE_SOURCE] === "supervisor" ? "supervisor" : undefined;
  return metadata[quoted] === "supervisor" ? "supervisor" : "unmarked";
}

function mergedUrl(workspace: Workspace) {
  const pr = workspace.githubRuntime?.pullRequest;
  return eligible(workspace) && pr?.isMerged && pr.headRefName &&
    pr.headRefName === workspace.gitRuntime?.currentBranch && !workspace.githubRuntime?.error ? pr.url : null;
}

export function registerSupervisorWorkspaces(
  server: PluginServerContext, archive: Archive,
  grants = createGrantStore(pluginDataFile("worktree-grants.json")),
  resolveBot?: (agentId: string) => Promise<BotRecord | undefined>,
  botCleanup?: ReturnType<typeof registerBotCleanup>,
  upstream?: Upstream,
) {
  const settings = server.registerSettings(supervisorSettings);
  const issuing = new Map<string, Issued>();
  const signing = new Set<string>();
  const suppressed = new Set<string>();
  const attempted = new Map<string, string>();
  let permissionVersion = 0;
  const notices = new Map<string, string>();
  const pending = new Map<string, Promise<void>>();
  let closed = false;
  let watching: Promise<(() => Promise<void>) | undefined> | undefined;
  const restore = settings.read().then((state) => grants.restrict(state.status === "ready" ? state.values : null, state.revision, true))
    .catch(() => grants.restrict(null, ""));
  const unwatchSettings = settings.subscribe((state) => {
    permissionVersion++;
    issuing.clear();
    const values = state.status === "ready" ? { ...state.values } : null;
    return restore.then(() => grants.restrict(values, state.revision));
  });
  async function read() {
    const state = await settings.read().catch(() => null);
    return !closed && state?.status === "ready" ? { ...state.values, revision: state.revision } : null;
  }

  const alerts = new Map<string, string>();
  async function legacyTopic(caller: string, parent: string, botId: string) {
    const bot = await resolveBot?.(caller);
    return bot?.id === botId && bot.threads.some(topic =>
      topic.agentId === caller && !topic.endedAt && topic.workspaceId === parent);
  }

  async function taskTopic(paseo: Paseo, ws: Workspace) {
    const caller = ws.metadata?.[SUPERVISOR_AGENT];
    const botId = ws.metadata?.[TASK_BOT];
    if (typeof caller !== "string" || typeof botId !== "string" || !botId || !ws.parentWorkspaceId) return;
    if (upstreamOwnerKey(botId)) {
      if (eligible(ws) && (await taskCaller(paseo, caller, ws.parentWorkspaceId, upstream))?.botId === botId) return caller;
    } else if (await legacyTopic(caller, ws.parentWorkspaceId, botId)) return caller;
  }

  async function alertTask(paseo: Paseo, ws: Workspace, key: string) {
    const agentId = await taskTopic(paseo, ws);
    if (closed || !agentId || alerts.get(ws.id) !== key) return;
    const result = await server.notifications.send({
      key, title: ws.status === "failed" ? "Bot 任务失败" : "Bot 任务等待输入",
      body: ws.title || ws.name, open: { type: "agent", agentId },
    });
    if (result.status === "rate_limited") alerts.delete(ws.id);
  }

  async function localCompletion(paseo: Paseo, id: string) {
    const grant = grants.get(id);
    if (process.env.PREVIEW_MODE === "true" || !botCleanup || !grant?.local || !grant.botId) return;
    const ws = await paseo.workspaces.ref(id).refresh();
    const version = permissionVersion;
    const authorized = async (fresh: Workspace) => !!await taskTopic(paseo, fresh) && !!(await read())?.autoArchiveBotLocal &&
      !closed && version === permissionVersion && grants.get(id) === grant &&
      fresh.createdAt === ws?.createdAt && fingerprint(fresh) === grant.proof && fresh.metadata?.[TASK_BOT] === grant.botId;
    if (!ws || ws.id !== id || ws.pinnedAt || ws.status !== "done" || !await authorized(ws)) return;
    const message = await botCleanup.clean(paseo, ws, true, authorized).catch(() => "归档结果待核对");
    if (!message) await grants.forget(id);
    if (message !== "尚无已结束的执行会话") await botCleanup.record(ws, grant.botId, true, message);
  }

  async function handleCompletion(paseo: Paseo, id: string, url: string | null) {
    const config = await read();
    if (!config || (!config.remindAfterMerge && !config.autoArchive && !config.autoArchiveBot)) return;
    const handle = paseo.workspaces.ref(id);
    const ws = await handle.refresh();
    if (!ws || ws.id !== id || !eligible(ws) || mergedUrl(ws) !== url || ws.status !== "done" || closed) return;
    const task = ws.metadata?.[TASK_BOT];
    if (task && (process.env.PREVIEW_MODE === "true" || ws.pinnedAt || !await taskTopic(paseo, ws))) return;
    const grant = grants.get(id);
    if (grant && grant.botId === task && (grant.botId ? config.autoArchiveBot : config.autoArchive) && fingerprint(ws) === grant.proof &&
        (!grant.prNumber || (url && ws.githubRuntime?.pullRequest?.number === grant.prNumber)) &&
        (url || (grant.closedTasks && !ws.githubRuntime?.pullRequest && !ws.githubRuntime?.error))) {
      const version = permissionVersion;
      const authorized = async () => {
        const current = await read();
        return (!task || !!await taskTopic(paseo, ws)) && version === permissionVersion && !!current && (grant.botId ? current.autoArchiveBot : current.autoArchive) &&
          ((!!url && !grant.checkout) || current.archiveClosedTasks) &&
          grants.get(id) === grant && fingerprint(ws) === grant.proof;
      };
      const deleteBranch = async () => {
        const current = await read();
        return !grant.botId && version === permissionVersion && !grant.checkout && grant.deleteBranch && !!current?.autoArchive && current.deleteMergedBranch;
      };
      const archived = await archive(paseo, ws, url, authorized, deleteBranch, grant.checkout).catch(() => false);
      if (grant.botId && botCleanup) {
        await botCleanup.record(ws, grant.botId, true, archived ? "" : "合并、会话或文件安全检查未通过");
      }
      if (archived) {
        await grants.forget(id);
        return;
      }
    }
    if (task || suppressed.has(id) || !url || !config.remindAfterMerge || closed || ws.metadata?.[NOTICE_KEY] === url || notices.get(id) === url ||
      !(await read())?.remindAfterMerge) return;
    const sent = await server.notifications.send({
      key: "supervisor-merged-" + id + "-" + ws.githubRuntime?.pullRequest?.number,
      title: "主管工作区的 PR 已合并",
      body: (ws.title || ws.name) + " 仍保留在工作区列表中。请检查后再归档。",
      open: { type: "workspace", workspaceId: id },
    });
    if (sent.status === "rate_limited" || closed) return;
    notices.set(id, url);
    await handle.setMetadata({ [NOTICE_KEY]: url });
  }

  function consider(paseo: Paseo, ws: Workspace) {
    if (closed || (signing.has(ws.id) && !grants.get(ws.id))) return;
    if (ws.metadata?.[TASK_BOT] && !ws.archivingAt && !ws.pinnedAt && !ws.background && !ws.internal &&
        (ws.status === "failed" || ws.status === "needs_input")) {
      const key = "bot-task-" + ws.id + "-" + ws.status;
      if (alerts.get(ws.id) !== key) {
        alerts.set(ws.id, key);
        void alertTask(paseo, ws, key).catch(() => alerts.delete(ws.id));
      }
    } else alerts.delete(ws.id);
    const url = mergedUrl(ws);
    const local = grants.get(ws.id)?.local;
    if (!local && !eligible(ws)) return;
    if (ws.status !== "done") {
      attempted.delete(ws.id);
      return;
    }
    const grant = grants.get(ws.id);
    if (pending.has(ws.id) || (!local && !url && (!grant?.closedTasks || ws.githubRuntime?.pullRequest || ws.githubRuntime?.error)) ||
        (url && !grant && (ws.metadata?.[NOTICE_KEY] === url || notices.get(ws.id) === url))) return;
    const key = JSON.stringify([url, ws.activityAt, ws.pinnedAt, ws.setupStatus, ws.scripts, ws.gitRuntime?.currentBranch]);
    if (attempted.get(ws.id) === key) return;
    attempted.set(ws.id, key);
    const job = (local ? localCompletion(paseo, ws.id) : handleCompletion(paseo, ws.id, url))
      .catch(() => { console.warn("[workspace-management] merge check unavailable"); })
      .finally(() => pending.delete(ws.id));
    pending.set(ws.id, job);
  }

  async function watch(paseo: Paseo) {
    await restore;
    if (closed) return;
    const first = await paseo.workspaces.list({ subscribe: {}, page: { limit: 100 } });
    const { subscription } = first;
    const seen = new Set<string>();
    async function remaining() {
      let page = first.pageInfo;
      while (!closed && page.hasMore && page.nextCursor && !seen.has(page.nextCursor)) {
        seen.add(page.nextCursor);
        const result = await paseo.workspaces.list({ page: { cursor: page.nextCursor, limit: 100 } });
        result.entries.forEach((ws) => consider(paseo, ws));
        page = result.pageInfo;
      }
    }
    const unsubscribe = subscription.subscribe({
      snapshot: ({ entries }) => entries.forEach((ws) => consider(paseo, ws)),
      update(message) {
        if (message.type === "workspace_update" && message.payload.kind === "upsert") {
          consider(paseo, message.payload.workspace);
        }
      },
    });
    first.entries.forEach((ws) => consider(paseo, ws));
    void remaining().catch(() => console.warn("[workspace-management] incomplete initial workspace list"));
    return async () => {
      unsubscribe();
      await subscription.release();
    };
  }

  function observe(paseo: Paseo) {
    if (closed || watching) return;
    watching = watch(paseo).catch(() => {
      watching = undefined;
      return undefined;
    });
  }

  const removeBefore = server.addHook("workspace.create.before", async ({ request }, { paseo }) => {
    if (request.internal || request.background || !taskCandidate(request.metadata)) return;
    const supervisor = request.source.kind === "worktree" && isSupervisorSource(request.metadata);
    if (!supervisor && (!resolveBot || !request.callerAgentId)) return;
    const version = permissionVersion;
    const config = await read();
    if (!config) return;
    const caller = request.callerAgentId;
    const actor = caller ? (await boundedProbe(AbortSignal.timeout(2000),
      () => paseo.agents.ref(caller).refresh()).catch(() => null))?.agent : null;
    const botId = actor && boundBotId(actor);
    const bot = actor && botId && resolveBot ? await resolveBot(actor.id).catch(() => undefined) : undefined;
    const task = bot && bot.id === botId && actor && actor.id === caller && !actor.internal &&
      !actor.archivedAt && !isExcludedBotSession(actor) && bot.threads.some(topic =>
        topic.agentId === caller && !topic.endedAt && topic.workspaceId === actor.workspaceId);
    if (!task && !supervisor) return;
    if (!task && caller && (!actor || actor.id !== caller || actor.internal || actor.archivedAt ||
      isExcludedBotSession(actor) || isUpstreamHelper(actor) || isUpstreamRoutine(actor) ||
      Object.hasOwn(actor.labels ?? {}, UPSTREAM_BOT_LABEL) ||
      Object.hasOwn(actor.metadata ?? {}, BOT_ID_METADATA_KEY) ||
      Object.hasOwn(actor.labels ?? {}, BOT_ID_METADATA_KEY))) {
      const metadata = { ...request.metadata };
      delete metadata[WORKSPACE_SOURCE];
      return { ...request, metadata };
    }
    const metadata = { ...request.metadata };
    delete metadata[CREATION_KEY];
    delete metadata[SUPERVISOR_AGENT];
    delete metadata[TASK_BOT];
    if (actor) metadata[SUPERVISOR_AGENT] = actor.id;
    if (task) {
      metadata[TASK_BOT] = bot.id;
      metadata[WORKSPACE_SOURCE] = "supervisor";
      if (request.source.kind !== "worktree") {
        if (config.autoArchiveBotLocal && version === permissionVersion && actor.workspaceId) {
          const key = randomUUID();
          if (issuing.size >= 100) issuing.delete(issuing.keys().next().value!);
          issuing.set(key, { local: true, botId: bot.id, caller: actor.id, parent: actor.workspaceId,
            checkout: false, closedTasks: false, deleteBranch: false });
          metadata[CREATION_KEY] = key;
        }
        return { ...request, metadata };
      }
    }
    if (request.source.kind !== "worktree") return;
    const checkout = request.source.action === "checkout";
    const prNumber = request.source.checkoutSource?.number ?? request.source.githubPrNumber;
    const branch = checkout ? request.source.refName : request.source.branchName;
    const supported = checkout ? config.archiveClosedTasks && (branch || prNumber)
      : request.source.action === "branch-off" && branch && !prNumber;
    if (version === permissionVersion && (task ? config.autoArchiveBot && !checkout : config.autoArchive) && actor?.workspaceId && supported) {
      const key = randomUUID();
      if (issuing.size >= 100) issuing.delete(issuing.keys().next().value!);
      issuing.set(key, { botId: task ? bot.id : undefined, caller: actor.id, parent: actor.workspaceId, branch, checkout, prNumber,
        closedTasks: !task && config.archiveClosedTasks, deleteBranch: !task && !checkout && config.deleteMergedBranch });
      metadata[CREATION_KEY] = key;
    }
    const title = request.title || request.source.branchName || request.source.refName || "任务";
    return {
      ...request, title: task ? request.title : supervisorTitle(title, config),
      metadata,
    };
  });

  async function prepareAfter(paseo: Paseo, ws: Workspace, caller: string, source: "supervisor" | "unmarked",
    config: SupervisorSettings & { revision: string }, version: number): Promise<
      { kind: "updated"; workspace: Workspace } | { kind: "keep" } | { kind: "suppress" }
    > {
    if (!ws.parentWorkspaceId || ws.parentWorkspaceId === ws.id) return { kind: "keep" };
    const handle = paseo.workspaces.ref(ws.id);
    signing.add(ws.id);
    try {
      const checked = await inspectTaskCaller(paseo, caller, ws.parentWorkspaceId, upstream);
      if (checked.status === "rejected") return { kind: "suppress" };
      if (checked.status !== "ok") return { kind: "keep" };
      const { botId } = checked;
      if (!botId && source !== "supervisor") return { kind: "keep" };
      if (botId && !upstreamOwnerKey(botId) && !await legacyTopic(caller, ws.parentWorkspaceId, botId)) return { kind: "suppress" };
      if (closed || version !== permissionVersion) return botId ? { kind: "suppress" } : { kind: "keep" };
      const ownership = { [WORKSPACE_SOURCE]: "supervisor", [SUPERVISOR_AGENT]: caller,
        ...(botId ? { [TASK_BOT]: botId } : {}) };
      if (!(botId ? config.autoArchiveBot : config.autoArchive)) {
        if (!botId && isSupervisorSource(ws.metadata)) return { kind: "keep" };
        const markers = botId ? ownership : { [WORKSPACE_SOURCE]: "supervisor" };
        await handle.setMetadata(markers);
        return { kind: "updated", workspace: { ...ws, metadata: { ...ws.metadata, ...markers } } };
      }
      const patch = { ...ownership, [CREATION_KEY]: randomUUID() };
      const expected = fingerprint({ ...ws, metadata: { ...ws.metadata, ...patch } });
      if (!expected) return botId ? { kind: "suppress" } : { kind: "keep" };
      await handle.setMetadata(patch);
      await pending.get(ws.id);
      const refreshed = await handle.refresh();
      if (!refreshed || !eligible(refreshed) || refreshed.pinnedAt || refreshed.metadata?.[TASK_BOT] !== (botId ?? undefined) ||
          closed || version !== permissionVersion || grants.get(ws.id)) {
        return botId ? { kind: "suppress" } : { kind: "keep" };
      }
      const proof = fingerprint(refreshed);
      if (proof !== expected) return botId ? { kind: "suppress" } : { kind: "keep" };
      attempted.delete(ws.id);
      await grants.put({ id: ws.id, ...(botId ? { botId } : {}), revision: config.revision, proof, checkout: false,
        closedTasks: false, deleteBranch: false });
      return { kind: "updated", workspace: refreshed };
    } finally {
      signing.delete(ws.id);
    }
  }

  const removeAfter = server.addHook("workspace.create.after", async ({ workspace }, context) => {
    const version = permissionVersion;
    const paseo = backgroundPaseo(server, context);
    if (!workspace.projectId || workspace.untrusted || workspace.archivedAt) return;
    if (workspace.metadata?.[TASK_BOT]) observe(paseo);
    const marked = isSupervisorSource(workspace.metadata);
    const caller = context.origin?.agentId;
    const source = creationSource(workspace.metadata);
    const fallback = typeof caller === "string" && caller.trim() !== "" && source !== undefined;
    if (!marked && !fallback) return;
    await restore;
    const config = await read();
    if (!config) return;
    const handle = context.paseo.workspaces.ref(workspace.id);
    let ws = await handle.refresh();
    if (!ws || ws.id !== workspace.id || ws.projectId !== workspace.projectId || closed) return;
    const prepared = marked && (eligible(ws) || (ws.metadata?.[TASK_BOT] && ["local_checkout", "directory"].includes(ws.workspaceKind)));
    const key = workspace.metadata[CREATION_KEY];
    if (prepared && typeof key === "string") {
      const issued = issuing.get(key);
      issuing.delete(key);
      const proof = fingerprint(ws);
      if (proof && issued && (issued.local ? config.autoArchiveBotLocal : issued.botId ? config.autoArchiveBot : config.autoArchive) &&
        !!issued.local === (ws.workspaceKind !== "worktree") &&
        issued.botId === ws.metadata?.[TASK_BOT] && ws.metadata?.[CREATION_KEY] === key &&
        issued.caller === ws.metadata[SUPERVISOR_AGENT] && issued.parent === ws.parentWorkspaceId &&
        (!issued.branch || (ws.gitRuntime ? ws.gitRuntime.currentBranch : ws.branch) === issued.branch) && ws.workspaceDirectory === workspace.cwd) {
        await grants.put({ local: issued.local, botId: issued.botId, revision: config.revision, id: ws.id, proof, checkout: issued.checkout, prNumber: issued.prNumber,
          closedTasks: issued.closedTasks, deleteBranch: issued.deleteBranch });
      }
    } else if (fallback && creationSource(ws.metadata) === source && ws.workspaceKind === "worktree" &&
        !ws.pinnedAt && !ws.background && !ws.internal && !ws.archivingAt && ws.workspaceDirectory === workspace.cwd && !grants.get(ws.id)) {
      if (signing.has(ws.id)) return;
      const outcome = await prepareAfter(context.paseo, ws, caller, source, config, version);
      if (outcome.kind === "suppress") {
        suppressed.add(ws.id);
        return;
      }
      if (outcome.kind === "updated") ws = outcome.workspace;
      else if (!prepared) return;
    } else if (!prepared) return;
    observe(paseo);
    if (grants.get(ws.id)) consider(paseo, ws);
    if (!ws.metadata?.[TASK_BOT] && config.label && !closed && !ws.labels?.includes(config.label)) {
      await handle.setLabel(config.label, { assigned: true }).catch(() => {
        console.warn("[workspace-management] workspace label unavailable");
      });
    }
  });
  const removeArchive = server.addHook("workspace.archive.after", async ({ workspace }) => {
    alerts.delete(workspace.id);
    attempted.delete(workspace.id);
    notices.delete(workspace.id);
    suppressed.delete(workspace.id);
    await grants.forget(workspace.id);
  });
  const removeTurn = server.addHook("agent.turn.after", async (_event, context) => observe(backgroundPaseo(server, context)));

  async function onSessionEnd(paseo: Paseo, id: string | null) {
    observe(paseo);
    await restore;
    if (closed || !id || !grants.get(id)) return;
    await pending.get(id);
    if (closed || !grants.get(id)) return;
    const ws = await paseo.workspaces.ref(id).refresh().catch(() => null);
    if (ws?.id === id) {
      attempted.delete(id);
      consider(paseo, ws);
    }
  }
  const removeClose = server.addHook("agent.close.after", async ({ agent }, context) => {
    void onSessionEnd(backgroundPaseo(server, context), agent.workspaceId);
  });
  const removeAgentArchive = server.addHook("agent.archive.after", async ({ agent }, context) => {
    void onSessionEnd(backgroundPaseo(server, context), agent.workspaceId);
  });

  async function close() {
    closed = true;
    removeClose();
    removeAgentArchive();
    removeTurn();
    removeBefore();
    removeAfter();
    removeArchive();
    await unwatchSettings();
    const stop = await watching;
    if (stop) await stop().catch(() => {});
    await Promise.allSettled(pending.values());
    await restore;
    await grants.flush();
    await botCleanup?.flush().catch(() => console.warn("[bot-tasks] history unavailable"));
  }
  return Object.assign(close, { observe });
}
