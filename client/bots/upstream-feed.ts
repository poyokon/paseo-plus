import type { PluginClientContext } from "@getpaseo/plugin/client";
import { UPSTREAM_BOT_LABEL } from "../../shared/bots";
import { upstreamConversation, type Conversation } from "../sidebar-view/upstream";

type Agents = PluginClientContext["paseo"]["agents"];
type Page = Awaited<ReturnType<Agents["list"]>>;
type Update = Parameters<Parameters<Agents["subscribe"]>[0]>[0];
export type UpstreamSessions = ReadonlyMap<string, Conversation | null>;

const options = {
  includeBackground: true,
  filter: { includeBackground: true, includeArchived: false },
  sort: [{ key: "updated_at" as const, direction: "desc" as const }],
};

export function watchUpstreamSessions(agents: Agents, publish: (rows: UpstreamSessions) => void) {
  const rows = new Map<string, Conversation | null>();
  let flush: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | undefined;
  let failures = 0;
  function changed() {
    if (flush) return;
    flush = setTimeout(() => {
      flush = undefined;
      publish(new Map(rows));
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
      if (agent && !agent.labels[UPSTREAM_BOT_LABEL] && !rows.has(id)) return;
      const next = agent && upstreamConversation(agent);
      const current = rows.get(id);
      if (current && next && Date.parse(current.statusEnteredAt) > Date.parse(next.statusEnteredAt)) return;
      if (current === next) return;
      rows.set(id, next);
      changed();
    }

    async function snapshot(page: Page) {
      if (signal.aborted) return;
      const run = ++generation;
      const live = touched = new Set<string>();
      const missing = new Set(rows.keys());
      try {
        while (!signal.aborted && generation === run) {
          for (const { agent } of page.entries) {
            if (live.has(agent.id) || !agent.labels[UPSTREAM_BOT_LABEL]) continue;
            missing.delete(agent.id);
            rows.set(agent.id, upstreamConversation(agent));
            changed();
          }
          const cursor = page.pageInfo.nextCursor;
          if (!cursor) {
            for (const id of missing) {
              if (!live.has(id) && rows.get(id)) {
                rows.set(id, null);
                changed();
              }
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
