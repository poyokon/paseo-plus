import { readFile } from "node:fs/promises";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { isExcludedBotSession } from "../../shared/bots";
import { parseChoicesBlock, segmentQuickChoicesMessage } from "../../shared/quick-choices";
import {
  ignoreSidebarDecision, readSidebarPending, sidebarDecisionSchema, watchSidebarPending,
} from "../../shared/sidebar-pending";
import { pluginDataFile, writeJsonAtomic } from "../data-dir";
import { withAbort } from "../next-prompt/predictor";

type Paseo = PluginHandlerContext["paseo"];
type Timeline = Awaited<ReturnType<ReturnType<Paseo["agents"]["ref"]>["timeline"]["refetch"]>>;
type Agent = NonNullable<Timeline["agent"]>;
const storedDecision = sidebarDecisionSchema.extend({ ignored: z.boolean() });
type StoredDecision = z.infer<typeof storedDecision>;

function isEligible(agent: Agent) {
  return Boolean(agent.workspaceId) && !agent.archivedAt && agent.status !== "closed" &&
    !agent.internal && !isExcludedBotSession(agent) &&
    !Object.hasOwn(agent.labels, "paseo-plus.factory-v2-run") &&
    !Object.hasOwn(agent.labels, "paseo-plus.factory-v2-slot");
}

export function latestChoicesTurn(entries: Timeline["entries"], expectedTurnId?: string): string | undefined {
  const latestTurn = entries.findLast((entry) => entry.turnId)?.turnId;
  if (!latestTurn || (expectedTurnId !== undefined && latestTurn !== expectedTurnId)) return;
  const start = entries.findLastIndex(({ item }) => item.type === "user_message");
  let assistantText = "";
  const hasChoices = () => assistantText.length > 0 &&
    segmentQuickChoicesMessage(assistantText, "complete").some((part) =>
      part.kind === "choices" && part.complete && parseChoicesBlock(part.code).ok);
  for (const { item, turnId } of entries.slice(start + 1)) {
    if (turnId === latestTurn && item.type === "assistant_message") {
      assistantText += item.text;
    } else {
      if (hasChoices()) return latestTurn;
      assistantText = "";
    }
  }
  return hasChoices() ? latestTurn : undefined;
}

export function registerSidebarPending(
  server: PluginServerContext,
  isInspection: (agentId: string) => boolean,
  file = pluginDataFile("sidebar-pending.json"),
  observeWorkspaces?: (paseo: Paseo) => void,
) {
  const lifetime = new AbortController();
  const listeners = new Set<() => void>();
  const scans = new Map<string, object>();
  const activeTurns = new Map<string, string | null>();
  let backfill: Set<string> | null = new Set();
  let started = false;
  let records = new Map<string, StoredDecision>();
  const loaded = readFile(file, "utf8").then((json) => {
    records = new Map(z.array(storedDecision).parse(JSON.parse(json)).map((item) => [item.agentId, item]));
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") console.warn("[sidebar-pending] 无法读取待决策记录", error.code ?? error.name);
  });
  let queue = loaded;

  function update(agentId: string, change: (previous?: StoredDecision) => StoredDecision | undefined, valid = () => true) {
    const result = queue.then(async () => {
      if (lifetime.signal.aborted || !valid()) return false;
      const previous = records.get(agentId);
      const next = change(previous);
      if (next === previous) return false;
      const updated = new Map(records);
      if (next) updated.set(agentId, next);
      else updated.delete(agentId);
      await writeJsonAtomic(file, [...updated.values()]);
      records = updated;
      for (const notify of listeners) notify();
      return true;
    });
    queue = result.then(() => {}, (error: NodeJS.ErrnoException) => {
      console.warn("[sidebar-pending] 无法保存待决策记录", error.code ?? error.name);
    });
    return result;
  }

  function invalidate(agentId: string) {
    backfill?.add(agentId);
    scans.delete(agentId);
    return update(agentId, () => undefined);
  }

  async function scan(paseo: Paseo, agentId: string, expectedTurnId?: string) {
    if (lifetime.signal.aborted) return;
    const token = {};
    scans.set(agentId, token);
    const valid = () => scans.get(agentId) === token;
    try {
      const page = await withAbort(paseo.agents.ref(agentId).timeline.refetch({
        direction: "tail", limit: 1, wholeTurns: true,
      }), AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]));
      const agent = page.agent;
      if (page.error || !agent) return;
      const busy = agent.status === "running" || agent.status === "initializing" || Boolean(agent.activeTurn);
      if (busy && (expectedTurnId === undefined || agent.activeTurn?.turnId !== expectedTurnId)) return;
      if (expectedTurnId !== undefined && page.entries.findLast((entry) => entry.turnId)?.turnId !== expectedTurnId) return;
      const turnId = isEligible(agent) && !isInspection(agentId) ?
        latestChoicesTurn(page.entries, expectedTurnId) : undefined;
      await update(agentId, (old) => {
        if (!turnId || !agent.workspaceId) return undefined;
        if (old?.turnId === turnId && old.workspaceId === agent.workspaceId) return old;
        return { kind: "decision", agentId, turnId, workspaceId: agent.workspaceId, ignored: false };
      }, valid);
    } catch {
      if (!lifetime.signal.aborted) console.warn("[sidebar-pending] 无法核对会话末轮");
    } finally {
      if (valid()) scans.delete(agentId);
    }
  }

  async function warm(paseo: Paseo) {
    const touched = backfill;
    if (!touched || started || lifetime.signal.aborted) return;
    started = true;
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(60_000)]);
    try {
      let cursor: string | undefined;
      do {
        const { entries, pageInfo } = await withAbort(paseo.agents.list({
          filter: { statuses: ["idle", "error"] }, page: { limit: 50, cursor }, signal,
        }), signal);
        for (let index = 0; index < entries.length; index += 4) {
          if (signal.aborted) return;
          await Promise.all(entries.slice(index, index + 4).map(({ agent }) =>
            isEligible(agent) && !touched.has(agent.id) ? scan(paseo, agent.id) : undefined));
        }
        cursor = pageInfo.nextCursor ?? undefined;
      } while (cursor);
    } catch {
      if (!signal.aborted) console.warn("[sidebar-pending] 无法回填现有会话");
    } finally {
      backfill = null;
    }
  }

  function snapshot(hostId: string) {
    return {
      hostId,
      decisions: [...records.values()].filter(({ ignored }) => !ignored).map(({ ignored: _, ...item }) => item),
    };
  }

  server.handle(readSidebarPending, async (_input, { paseo }) => {
    void warm(paseo);
    const [{ self }] = await Promise.all([paseo.hosts.list(), loaded]);
    return snapshot(self.serverId);
  });
  server.handle(ignoreSidebarDecision, async ({ agentId, turnId }) => ({
    ok: await update(agentId, (old) => old?.turnId === turnId && !old.ignored ? { ...old, ignored: true } : old),
  }));
  server.handle(watchSidebarPending, (_input, { paseo, push, signal }) => {
    if (signal.aborted || lifetime.signal.aborted) return;
    observeWorkspaces?.(paseo);
    void warm(paseo);
    let sending = false;
    let dirty = false;
    const host = paseo.hosts.list().then(({ self }) => self.serverId);
    function stop() {
      listeners.delete(notify);
      signal.removeEventListener("abort", stop);
      lifetime.signal.removeEventListener("abort", stop);
    }
    async function send() {
      sending = true;
      try {
        const [hostId] = await Promise.all([host, loaded]);
        while (dirty && listeners.has(notify)) {
          dirty = false;
          await push(snapshot(hostId));
        }
      } catch {
        stop();
      } finally {
        sending = false;
      }
    }
    function notify() {
      dirty = true;
      if (!sending) void send();
    }
    listeners.add(notify);
    signal.addEventListener("abort", stop, { once: true });
    lifetime.signal.addEventListener("abort", stop, { once: true });
    notify();
  });

  async function close(agentId: string) {
    activeTurns.delete(agentId);
    await invalidate(agentId);
  }
  const removeHooks = [
    server.addHook("agent.turn.before", async ({ agent, turnId }) => {
      if (!isExcludedBotSession(agent)) activeTurns.set(agent.id, turnId);
      await invalidate(agent.id);
    }),
    server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
      const activeTurn = activeTurns.get(agent.id);
      if (activeTurn && activeTurn !== turnId) return;
      activeTurns.delete(agent.id);
      backfill?.add(agent.id);
      scans.delete(agent.id);
      if (turnId && outcome.kind === "completed" && !isExcludedBotSession(agent) && !isInspection(agent.id)) {
        void scan(paseo, agent.id, turnId);
      }
    }),
    server.addHook("agent.close.after", async ({ agent }) => close(agent.id)),
    server.addHook("agent.archive.after", async ({ agent }) => close(agent.id)),
  ];

  return async () => {
    for (const remove of removeHooks) remove();
    await queue;
    lifetime.abort();
  };
}
