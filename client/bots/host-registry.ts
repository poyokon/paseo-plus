import { getInsightsRoot } from "../../shared/insights";
import { sidebarBotsRpc, upstreamAvatarRpc, type SidebarBot } from "../../shared/upstream-bots";
import { settingsRpc, type RpcInput, type RpcOutput } from "@getpaseo/plugin";
import { captureTodo } from "../../shared/todos";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { botsSettings, readAvatarRpc, type BotRecord, type BotsSettingsValues } from "../../shared/bots";
import type { createBotListFeed } from "./list-feed";
import { watchUpstreamSessions, type UpstreamChildren, type UpstreamSessions } from "./upstream-feed";

type Directory = Pick<BotsSettingsValues, "workspaceRoot" | "projectId">;
export type BotHost = {
  bots: readonly BotRecord[];
  upstream: ReadonlyMap<string, SidebarBot>;
  sessions: UpstreamSessions;
  children: UpstreamChildren;
  capture(input: RpcInput<typeof captureTodo>): Promise<RpcOutput<typeof captureTodo>>;
  readUpstreamAvatar(botId: string, imageId: string): Promise<string | null>;
  directory?: Directory;
  insightsRoot?: string;
  readAvatar(id: string): Promise<{ image: string }>;
};

function createRegistry() {
  const sources = new Map<symbol, { hostId: string; host: BotHost } | null>();
  const listeners = new Set<() => void>();
  let snapshot: ReadonlyMap<string, BotHost> = new Map();
  function publish() {
    const next = new Map<string, BotHost>();
    for (const source of sources.values()) if (source) next.set(source.hostId, source.host);
    if (next.size === snapshot.size && [...next].every(([id, host]) => snapshot.get(id) === host)) return;
    snapshot = next;
    for (const listener of listeners) listener();
  }
  return {
    read: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    register() {
      const token = Symbol();
      sources.set(token, null);
      return {
        update(value: { hostId: string; host: BotHost } | null) {
          if (!sources.has(token)) return;
          sources.set(token, value);
          publish();
        },
        dispose() { if (sources.delete(token)) publish(); },
      };
    },
  };
}

const key = Symbol.for("paseo-plus.bot-hosts.v1");
const runtime = globalThis as typeof globalThis & { [key]?: ReturnType<typeof createRegistry> };
export const botHosts = runtime[key] ??= createRegistry();

export function registerBotHost(client: PluginClientContext, feed: ReturnType<typeof createBotListFeed>) {
  const source = botHosts.register();
  const capture: BotHost["capture"] = input => client.rpc(captureTodo, input);
  const readAvatar = (id: string) => client.rpc(readAvatarRpc, { id });
  const readUpstreamAvatar = (botId: string, imageId: string) => client.rpc(upstreamAvatarRpc, { botId, imageId });
  let upstream = new Map<string, SidebarBot>();
  let children: UpstreamChildren = new Map();
  let sessions: UpstreamSessions = new Map();
  let request = 0;
  async function refreshUpstream() {
    const current = ++request;
    try {
      const bots = await client.rpc(sidebarBotsRpc, {});
      if (disposed || current !== request) return;
      upstream = new Map(bots.map(bot => [bot.id, bot]));
      update();
    } catch {}
  }
  let directory: Directory | undefined;
  let insightsRoot: string | undefined;
  let generation = 0;
  let disposed = false;
  function update() {
    const { snapshot } = feed.read();
    source.update(snapshot?.hostId ? {
      hostId: snapshot.hostId, host: { bots: snapshot.bots, directory, insightsRoot, readAvatar, upstream, readUpstreamAvatar, sessions, children, capture },
    } : null);
  }
  void client.rpc(getInsightsRoot, {}).then(path => {
    if (disposed || typeof path !== "string") return;
    insightsRoot = path;
    update();
  }).catch(() => {});
  const stopList = feed.subscribe(update);
  const stopSessions = watchUpstreamSessions(client.paseo.agents, (next, descendants) => {
    children = descendants;
    sessions = next;
    update();
  });
  update();
  const contract = settingsRpc(botsSettings.id);
  async function refresh() {
    if (disposed) return;
    const run = ++generation;
    try {
      const result = await client.rpc(contract.read, {});
      if (disposed || run !== generation) return;
      const parsed = result.status === "ready" && botsSettings.schema.safeParse(result.values);
      directory = parsed && parsed.success
        ? { workspaceRoot: parsed.data.workspaceRoot, projectId: parsed.data.projectId } : undefined;
      update();
    } catch {}
  }
  const events = client.paseo.observeEvents(["status.plugin_settings_changed"]);
  void events.ready.catch(() => {});
  const stopSettings = events.subscribe({
    snapshot: () => {
      if (feed.read().error) feed.retry();
      void refresh();
      void refreshUpstream();
    },
    update(message) {
      if (message.type === "status" && message.payload.status === "plugin_settings_changed" &&
          message.payload.settingsId === botsSettings.id) void refresh();
      if (message.type === "status" && message.payload.status === "plugin_settings_changed" &&
          message.payload.settingsId === "bots") void refreshUpstream();
    },
  });
  void refresh();
  void refreshUpstream();
  return () => {
    if (disposed) return;
    disposed = true;
    stopSessions();
    stopList();
    source.dispose();
    stopSettings();
    void events.release().catch(() => {});
  };
}
