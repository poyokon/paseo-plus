import type { PluginClientContext } from "@getpaseo/plugin/client";
import { UPSTREAM_BOT_LABEL } from "../../shared/bots";
import { childSession, upstreamConversation, type ChildSession, type Conversation } from "../sidebar-view/upstream";

type Agents = PluginClientContext["paseo"]["agents"];
type Page = Awaited<ReturnType<Agents["list"]>>;
type Update = Parameters<Parameters<Agents["subscribe"]>[0]>[0];
export type UpstreamChildren = ReadonlyMap<string, ChildSession>;
export type UpstreamSessions = ReadonlyMap<string, Conversation | null>;

const options = {
  includeBackground: true,
  filter: { includeBackground: true, includeArchived: false },
  sort: [{ key: "updated_at" as const, direction: "desc" as const }],
};

export function watchUpstreamSessions(agents: Agents, publish: (rows: UpstreamSessions, children: UpstreamChildren) => void) {
  const children = new Map<string, ChildSession>();
  const rows = new Map<string, Conversation | null>();
  let flush: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | undefined;
  let failures = 0;
  function changed() {
    if (flush) return;
    flush = setTimeout(() => {
      flush = undefined;
      publish(new Map(rows), new Map(children));
    }, 40);
  }

  async function connect() {
    const controller = new AbortController();
    const { signal } = controller;
    const cleanups: (() => void)[] = [];
    stop = () => {
      controller.abort();
      for (const cleanup of cleanups.splice(0)) cleanup();
    };
    function failed() {
      if (signal.aborted) return;
      stop?.();
      retry = setTimeout(connect, Math.min(30_000, 1000 * 2 ** failures++));
    }

    let generation = 0;
    let touched: Set<string> | undefined;
    function update(event: Update) {
      if (signal.aborted) return;
      const agent = event.kind === "upsert" ? event.agent : null;
      const id = event.kind === "remove" ? event.agentId : event.agent.id;
      touched?.add(id);
      apply(id, agent);
    }

    function apply(id: string, agent: Page["entries"][number]["agent"] | null) {
      const previous = children.get(id);
      const current = rows.get(id);
      const updatedAt = previous?.updatedAt ?? current?.statusEnteredAt;
      if (agent && updatedAt && Date.parse(updatedAt) > Date.parse(agent.updatedAt)) return;

      const child = agent && childSession(agent);
      if (child) {
        children.set(id, child);
        if (previous?.parentId !== child.parentId || previous.parentHost !== child.parentHost ||
            previous.waiting !== child.waiting) changed();
      } else if (children.delete(id)) changed();

      if (!rows.has(id)) {
        if (agent && (child || !agent.labels[UPSTREAM_BOT_LABEL])) return;
        if (!agent && previous) return;
      }
      const next = agent && !child ? upstreamConversation(agent) : null;
      if (current === next) return;
      rows.set(id, next);
      changed();
    }

    async function snapshot(page: Page) {
      if (signal.aborted) return;
      const run = ++generation;
      const live = touched = new Set<string>();
      const missing = new Set([...rows.keys(), ...children.keys()]);
      try {
        while (!signal.aborted && generation === run) {
          for (const { agent } of page.entries) {
            if (live.has(agent.id)) continue;
            missing.delete(agent.id);
            apply(agent.id, agent);
          }
          const cursor = page.pageInfo.nextCursor;
          if (!cursor) {
            for (const id of missing) {
              if (!live.has(id)) apply(id, null);
            }
            touched = undefined;
            failures = 0;
            return;
          }
          page = await agents.list({ ...options, page: { limit: 100, cursor }, signal });
        }
      } catch {
        if (generation === run) failed();
      }
    }

    try {
      const first = await agents.list({ ...options, page: { limit: 100 }, subscribe: {}, signal });
      const { subscription } = first;
      const release = () => { void subscription.release().catch(() => {}); };
      if (signal.aborted) return release();
      cleanups.push(release);
      cleanups.push(agents.subscribe(event => {
        if (!event.subscriptionId) update(event);
      }));
      const unsubscribe = subscription.subscribe({
        snapshot,
        update(message) {
          if (message.type === "agent_update") update(message.payload);
        },
        error: failed,
      });
      if (signal.aborted) return unsubscribe();
      cleanups.push(unsubscribe);
      if (!generation) void snapshot(first);
    } catch {
      failed();
    }
  }
  void connect();
  return () => {
    stop?.();
    clearTimeout(retry);
    clearTimeout(flush);
  };
}
