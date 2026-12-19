import { randomUUID } from "node:crypto";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { boundBotId, isExcludedBotSession } from "../../shared/bots";
import {
  isSupervisorSource, SUPERVISOR_AGENT, supervisorSettings, supervisorTitle, WORKSPACE_SOURCE,
} from "../../shared/supervisor-workspaces";
import { boundedProbe } from "./cleanup-safety";
import type { createWorktreeManager } from "./service";

type Paseo = PluginHandlerContext["paseo"];
type Workspace = Awaited<ReturnType<Paseo["workspaces"]["list"]>>["entries"][number];
type Archive = ReturnType<typeof createWorktreeManager>["archiveSupervisor"];
const NOTICE_KEY = "paseo-plus.supervisorMergeNotice";
const CREATION_KEY = "paseo-plus.supervisorCreation";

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

export function registerSupervisorWorkspaces(server: PluginServerContext, archive: Archive) {
  const settings = server.registerSettings(supervisorSettings);
  const grants = new Map<string, Workspace>();
  const issuing = new Map<string, { caller: string; parent: string; branch: string }>();
  const notices = new Map<string, string>();
  const pending = new Map<string, Promise<void>>();
  let closed = false;
  let watching: Promise<(() => Promise<void>) | undefined> | undefined;
  const unwatchSettings = settings.subscribe((state) => {
    if (state.status !== "ready" || !state.values.autoArchive) {
      issuing.clear();
      grants.clear();
    }
  });
  async function read() {
    const state = await settings.read().catch(() => null);
    return !closed && state?.status === "ready" ? state.values : null;
  }

  async function handleMerge(paseo: Paseo, id: string, url: string) {
    const config = await read();
    if (!config || (!config.remindAfterMerge && !config.autoArchive)) return;
    const handle = paseo.workspaces.ref(id);
    const ws = await handle.refresh();
    if (!ws || ws.id !== id || mergedUrl(ws) !== url || ws.status !== "done" || closed) return;
    const grant = grants.get(id);
    if (grant && config.autoArchive) {
      const authorized = async () => (await read())?.autoArchive === true && grants.get(id) === grant;
      const archived = await archive(paseo, grant, url, authorized).catch(() => false);
      grants.delete(id);
      if (archived) return;
    }
    if (!config.remindAfterMerge || closed || ws.metadata?.[NOTICE_KEY] === url || notices.get(id) === url ||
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
    if (closed || !url || ws.status !== "done" || pending.has(ws.id) ||
      ws.metadata?.[NOTICE_KEY] === url || notices.get(ws.id) === url) return;
    const job = handleMerge(paseo, ws.id, url)
      .catch(() => { console.warn("[workspace-management] merge check unavailable"); })
      .finally(() => pending.delete(ws.id));
    pending.set(ws.id, job);
  }

  async function watch(paseo: Paseo) {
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
    if (config.autoArchive && actor?.workspaceId && request.source.action === "branch-off" &&
        request.source.branchName && !request.source.checkoutSource && !request.source.githubPrNumber) {
      const key = randomUUID();
      if (issuing.size >= 100) issuing.delete(issuing.keys().next().value!);
      issuing.set(key, { caller: actor.id, parent: actor.workspaceId, branch: request.source.branchName });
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
    const config = await read();
    if (!config) return;
    const handle = paseo.workspaces.ref(workspace.id);
    const ws = await handle.refresh();
    if (!ws || ws.id !== workspace.id || ws.projectId !== workspace.projectId || !eligible(ws) || closed) return;
    const key = workspace.metadata[CREATION_KEY];
    if (typeof key === "string") {
      const issued = issuing.get(key);
      issuing.delete(key);
      if (config.autoArchive && issued && ws.metadata?.[CREATION_KEY] === key &&
        issued.caller === ws.metadata[SUPERVISOR_AGENT] && issued.parent === ws.parentWorkspaceId &&
        ws.gitRuntime?.isPaseoOwnedWorktree && ws.gitRuntime.currentBranch === issued.branch &&
        ws.createdAt && ws.workspaceDirectory === workspace.cwd) grants.set(ws.id, ws);
    }
    observe(paseo);
    if (config.label && !closed && !ws.labels?.includes(config.label)) {
      await handle.setLabel(config.label, { assigned: true }).catch(() => {
        console.warn("[workspace-management] workspace label unavailable");
      });
    }
  });
  const removeArchive = server.addHook("workspace.archive.after", async ({ workspace }) => {
    grants.delete(workspace.id);
    notices.delete(workspace.id);
  });
  const removeTurn = server.addHook("agent.turn.after", async (_event, { paseo }) => observe(paseo));

  async function close() {
    closed = true;
    grants.clear();
    removeTurn();
    removeBefore();
    removeAfter();
    removeArchive();
    await unwatchSettings();
    const stop = await watching;
    if (stop) await stop().catch(() => {});
    await Promise.allSettled(pending.values());
  }
  return Object.assign(close, { observe });
}
