import assert from "node:assert/strict";
import type { BotService } from "../server/bots/service";

type Paseo = Parameters<InstanceType<typeof BotService>["ensure"]>[1];
type AgentQueue = Awaited<ReturnType<ReturnType<Paseo["agents"]["ref"]>["queue"]["list"]>>;

export function mockBotHost() {
  const workspaces = new Map<string, {
    id: string; projectId: string; title?: string; projectRootPath?: string; workspaceDirectory?: string;
    background?: boolean; archivingAt?: string; metadata?: Record<string, unknown>; source?: { path: string; projectId?: string };
  }>([
    ["project-workspace", { id: "project-workspace", projectId: "allowed" }],
    ["original", { id: "original", projectId: "allowed" }],
  ]);
  const projects = [{ projectId: "allowed", projectRootPath: "/allowed" }];
  const agents = new Map<string, {
    id: string; workspaceId: string; provider?: string; currentModeId?: string; status: string; title?: string; archivedAt?: string; activeTurn?: object;
    metadata: Record<string, unknown>; labels?: Record<string, string>; timeline: string[];
  }>();
  const sent: { agentId: string; text: string; messageId: string }[] = [];
  const queues = new Map<string, AgentQueue>();
  let onSend: ((agentId: string, text: string, messageId: string) => Promise<void>) | undefined;
  const calls = { metadata: 0, reload: 0, create: 0, workspaces: 0, config: "" };
  const archivedWorkspaces: string[] = [];
  const idempotencyKeys = new Map<string, string>();
  let beforeAgentCreate: ((input: { agentId: string; title?: string; metadata: Record<string, unknown> }) => Promise<void>) | undefined;
  let afterCreate: ((input: { agentId: string; title?: string; metadata: Record<string, unknown> }) => Promise<void>) | undefined;
  let onArchive: ((agentId: string) => Promise<void>) | undefined;
  let onWorkspaceArchive: ((workspaceId: string) => Promise<void>) | undefined;
  let workspaceCreateOverride: ((
    input: { workspaceId: string; background?: boolean; idempotencyKey?: string; title?: string; metadata: Record<string, unknown>; source: { path: string; projectId?: string } },
    defaultCreate: () => Promise<{ id: string; projectId: string; title?: string; projectRootPath?: string; workspaceDirectory?: string; metadata?: Record<string, unknown>; source?: { path: string; projectId?: string } }>,
  ) => Promise<unknown>) | undefined;
  let onAgentsList: (() => Promise<void>) | undefined;
  let agentsListError: Error | undefined;
  let metadataError: Error | undefined;
  let readProvidersSnapshot: (() => Promise<{
    entries: Array<{ provider: string; status: "ready" | "loading" | "error" | "unavailable"; enabled?: boolean }>;
    notModified?: boolean;
    compactSnapshot?: object;
  }>) | undefined = async () => ({ entries: [{ provider: "codex", status: "ready", enabled: true }] });
  const api = {
    hosts: { list: async () => ({ self: { serverId: "test-host" } }) },
    get providers() {
      return readProvidersSnapshot ? { snapshot: () => readProvidersSnapshot!() } : undefined;
    },
    agents: {
      list: async (options?: { filter?: { includeArchived?: boolean } }) => {
        await onAgentsList?.();
        if (agentsListError) throw agentsListError;
        const includeArchived = Boolean(options?.filter?.includeArchived);
        return {
          entries: [...agents.values()]
            .filter((agent) => includeArchived || !agent.archivedAt)
            .map((agent) => ({ agent })),
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
      ref: (id: string) => ({
        send: async (text: string, { messageId }: { messageId: string }) => {
          await onSend?.(id, text, messageId);
          sent.push({ agentId: id, text, messageId });
        },
        queue: { list: async (): Promise<AgentQueue> => queues.get(id) ?? { held: false, items: [] } },
        timeline: { refetch: async () => ({
          entries: sent.filter(item => item.agentId === id).map(item => ({
            item: { ...item, type: "user_message" },
          })),
        }) },
        refresh: async () => agents.has(id) ? { agent: agents.get(id) } : null,
        setMetadata: async (patch: Record<string, unknown>) => {
          calls.metadata++;
          if (metadataError) throw metadataError;
          const target = agents.get(id);
          assert.ok(target);
          for (const [key, value] of Object.entries(patch)) {
            if (value === null) delete target.metadata[key];
            else target.metadata[key] = value;
          }
        },
        reload: async () => { calls.reload++; return { agent: agents.get(id) }; },
        archive: async () => {
          await onArchive?.(id);
          const target = agents.get(id);
          if (target) target.archivedAt = new Date().toISOString();
        },
      }),
    },
    projects: { list: async () => ({ projects }) },
    workspaces: {
      ref: (id: string) => ({
        refresh: async () => workspaces.get(id) ?? null,
        agents: {
          create: async (input: { agentId: string; title?: string; metadata: Record<string, unknown>; config: { provider: string; thinkingOptionId: string; modeId: string } }) => {
            await beforeAgentCreate?.(input);
            calls.create++;
            calls.config = JSON.stringify(input.config);
            agents.set(input.agentId, { id: input.agentId, workspaceId: id, status: "idle", title: input.title,
              provider: input.config.provider.split("/")[0], currentModeId: input.config.modeId, metadata: input.metadata, timeline: [] });
            await afterCreate?.(input);
            return { id: input.agentId };
          },
        },
      }),
      archive: async (id: string) => {
        archivedWorkspaces.push(id);
        await onWorkspaceArchive?.(id);
        const target = workspaces.get(id);
        if (target) target.archivingAt = new Date().toISOString();
      },
      create: async (input: { workspaceId: string; background?: boolean; idempotencyKey?: string; title?: string; metadata: Record<string, unknown>; source: { path: string; projectId?: string } }) => {
        const defaultCreate = async () => {
          if (input.idempotencyKey) {
            const fingerprint = JSON.stringify({ title: input.title, source: input.source });
            const previous = idempotencyKeys.get(input.idempotencyKey);
            if (previous && previous !== fingerprint) throw new Error("Request failed: workspace_request_key_conflict");
            idempotencyKeys.set(input.idempotencyKey, fingerprint);
          }
          calls.workspaces++;
          let projectId = input.source.projectId;
          if (!projectId) {
            projectId = `directory-project-${projects.length}`;
            projects.push({ projectId, projectRootPath: input.source.path });
          }
          const projectRootPath = projects.find((entry) => entry.projectId === projectId)?.projectRootPath ?? input.source.path;
          const workspace = {
            id: input.workspaceId, projectId, title: input.title, projectRootPath,
            ...(input.background ? { background: true } : {}), workspaceDirectory: input.source.path, metadata: input.metadata, source: input.source,
          };
          workspaces.set(workspace.id, workspace);
          return workspace;
        };
        if (workspaceCreateOverride) {
          return workspaceCreateOverride(input, defaultCreate);
        }
        return defaultCreate();
      },
    },
  };
  return {
    paseo: api as unknown as Paseo, agents, workspaces, projects, calls, archivedWorkspaces, idempotencyKeys, sent, queues,
    onSend: (callback?: typeof onSend) => { onSend = callback; },
    failMetadata: (error: Error) => { metadataError = error; },
    onAgentsList: (callback?: typeof onAgentsList) => { onAgentsList = callback; },
    failAgentsList: (error?: Error) => { agentsListError = error; },
    onBeforeAgentCreate: (callback?: typeof beforeAgentCreate) => { beforeAgentCreate = callback; },
    onAgentCreate: (callback?: typeof afterCreate) => { afterCreate = callback; },
    onAgentArchive: (callback?: typeof onArchive) => { onArchive = callback; },
    onWorkspaceArchive: (callback?: typeof onWorkspaceArchive) => { onWorkspaceArchive = callback; },
    onWorkspaceCreate: (callback?: typeof workspaceCreateOverride) => { workspaceCreateOverride = callback; },
    setProvidersSnapshot: (callback: typeof readProvidersSnapshot) => { readProvidersSnapshot = callback; },
  };
}
