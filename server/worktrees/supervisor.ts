import { randomUUID } from "node:crypto";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { boundBotId, isExcludedBotSession } from "../../shared/bots";
import {
  isSupervisorSource, SUPERVISOR_AGENT, supervisorSettings, supervisorTitle, WORKSPACE_SOURCE,
} from "../../shared/supervisor-workspaces";
import { pluginDataFile } from "../data-dir";
import { CREATION_KEY, createGrantStore, fingerprint, type Grant } from "./grants";
import { boundedProbe } from "./cleanup-safety";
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

function mergedUrl(workspace: Workspace) {
  const pr = workspace.githubRuntime?.pullRequest;
  return eligible(workspace) && pr?.isMerged && pr.headRefName &&
    pr.headRefName === workspace.gitRuntime?.currentBranch && !workspace.githubRuntime?.error ? pr.url : null;
}

export function registerSupervisorWorkspaces(
  server: PluginServerContext, archive: Archive,
  grants = createGrantStore(pluginDataFile("worktree-grants.json")),
) {
  const settings = server.registerSettings(supervisorSettings);
  const issuing = new Map<string, Issued>();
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

  async function handleCompletion(paseo: Paseo, id: string, url: string | null) {
    const config = await read();
    if (!config || (!config.remindAfterMerge && !config.autoArchive)) return;
    const handle = paseo.workspaces.ref(id);
    const ws = await handle.refresh();
    if (!ws || ws.id !== id || !eligible(ws) || mergedUrl(ws) !== url || ws.status !== "done" || closed) return;
    const grant = grants.get(id);
    if (grant && config.autoArchive && fingerprint(ws) === grant.proof &&
        (!grant.prNumber || (url && ws.githubRuntime?.pullRequest?.number === grant.prNumber)) &&
        (url || (grant.closedTasks && !ws.githubRuntime?.pullRequest && !ws.githubRuntime?.error))) {
      const version = permissionVersion;
      const authorized = async () => {
        const current = await read();
        return version === permissionVersion && !!current?.autoArchive &&
          ((!!url && !grant.checkout) || current.archiveClosedTasks) &&
          grants.get(id) === grant && fingerprint(ws) === grant.proof;
      };
      const deleteBranch = async () => {
        const current = await read();
        return version === permissionVersion && !grant.checkout && grant.deleteBranch && !!current?.autoArchive && current.deleteMergedBranch;
      };
      const archived = await archive(paseo, ws, url, authorized, deleteBranch, grant.checkout).catch(() => false);
      if (archived) {
        await grants.forget(id);
        return;
      }
    }
    if (!url || !config.remindAfterMerge || closed || ws.metadata?.[NOTICE_KEY] === url || notices.get(id) === url ||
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
    const url = mergedUrl(ws);
    if (closed || !eligible(ws)) return;
    if (ws.status !== "done") {
      attempted.delete(ws.id);
      return;
    }
    const grant = grants.get(ws.id);
    if (pending.has(ws.id) || (!url && (!grant?.closedTasks || ws.githubRuntime?.pullRequest || ws.githubRuntime?.error)) ||
        (url && !grant && (ws.metadata?.[NOTICE_KEY] === url || notices.get(ws.id) === url))) return;
    const key = JSON.stringify([url, ws.activityAt, ws.pinnedAt, ws.setupStatus, ws.scripts, ws.gitRuntime?.currentBranch]);
    if (attempted.get(ws.id) === key) return;
    attempted.set(ws.id, key);
    const job = handleCompletion(paseo, ws.id, url)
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
    if (request.source.kind !== "worktree" || request.internal || request.background ||
      !isSupervisorSource(request.metadata)) return;
    const version = permissionVersion;
    const config = await read();
    if (!config) return;
    const caller = request.callerAgentId;
    const actor = caller ? (await boundedProbe(AbortSignal.timeout(2000),
      () => paseo.agents.ref(caller).refresh()).catch(() => null))?.agent : null;
    if (caller && (!actor || actor.id !== caller || actor.internal || actor.archivedAt ||
      isExcludedBotSession(actor) || boundBotId(actor))) {
      const metadata = { ...request.metadata };
      delete metadata[WORKSPACE_SOURCE];
      return { ...request, metadata };
    }
    const metadata = { ...request.metadata };
    delete metadata[CREATION_KEY];
    delete metadata[SUPERVISOR_AGENT];
    if (actor) metadata[SUPERVISOR_AGENT] = actor.id;
    const checkout = request.source.action === "checkout";
    const prNumber = request.source.checkoutSource?.number ?? request.source.githubPrNumber;
    const branch = checkout ? request.source.refName : request.source.branchName;
    const supported = checkout ? config.archiveClosedTasks && (branch || prNumber)
      : request.source.action === "branch-off" && branch && !prNumber;
    if (version === permissionVersion && config.autoArchive && actor?.workspaceId && supported) {
      const key = randomUUID();
      if (issuing.size >= 100) issuing.delete(issuing.keys().next().value!);
      issuing.set(key, { caller: actor.id, parent: actor.workspaceId, branch, checkout, prNumber,
        closedTasks: config.archiveClosedTasks, deleteBranch: !checkout && config.deleteMergedBranch });
      metadata[CREATION_KEY] = key;
    }
    const title = request.title || request.source.branchName || request.source.refName || "任务";
    return {
      ...request, title: supervisorTitle(title, config),
      metadata,
    };
  });

  const removeAfter = server.addHook("workspace.create.after", async ({ workspace }, { paseo }) => {
    if (workspace.untrusted || workspace.archivedAt || !isSupervisorSource(workspace.metadata)) return;
    await restore;
    const config = await read();
    if (!config) return;
    const handle = paseo.workspaces.ref(workspace.id);
    const ws = await handle.refresh();
    if (!ws || ws.id !== workspace.id || ws.projectId !== workspace.projectId || !eligible(ws) || closed) return;
    const key = workspace.metadata[CREATION_KEY];
    if (typeof key === "string") {
      const issued = issuing.get(key);
      issuing.delete(key);
      const proof = fingerprint(ws);
      if (proof && config.autoArchive && issued && ws.metadata?.[CREATION_KEY] === key &&
        issued.caller === ws.metadata[SUPERVISOR_AGENT] && issued.parent === ws.parentWorkspaceId &&
        (!issued.branch || ws.gitRuntime?.currentBranch === issued.branch) && ws.workspaceDirectory === workspace.cwd) {
        await grants.put({ revision: config.revision, id: ws.id, proof, checkout: issued.checkout, prNumber: issued.prNumber,
          closedTasks: issued.closedTasks, deleteBranch: issued.deleteBranch });
      }
    }
    observe(paseo);
    if (grants.get(ws.id)) consider(paseo, ws);
    if (config.label && !closed && !ws.labels?.includes(config.label)) {
      await handle.setLabel(config.label, { assigned: true }).catch(() => {
        console.warn("[workspace-management] workspace label unavailable");
      });
    }
  });
  const removeArchive = server.addHook("workspace.archive.after", async ({ workspace }) => {
    attempted.delete(workspace.id);
    notices.delete(workspace.id);
    await grants.forget(workspace.id);
  });
  const removeTurn = server.addHook("agent.turn.after", async (_event, { paseo }) => observe(paseo));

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
  const removeClose = server.addHook("agent.close.after", async ({ agent }, { paseo }) => {
    void onSessionEnd(paseo, agent.workspaceId);
  });
  const removeAgentArchive = server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
    void onSessionEnd(paseo, agent.workspaceId);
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
  }
  return Object.assign(close, { observe });
}
