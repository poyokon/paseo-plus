import { createHash } from "node:crypto";
import { basename } from "node:path";
import { containsCredential } from "../auto-review/policy";
import type { PaseoApi, PaseoAgentListResult } from "./paseo-types";
import type { StatsAgentMetadata, StatsDirectoryAgent } from "./stats-types";

const MAX_PAGES = 50;
const text = (value: string | null | undefined, max: number): string | null => value?.trim().slice(0, max) || null;
const count = (value: number | undefined): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
const localPath = /(?:^|[\s:"'`])(?:\/(?!\/)[^\s/]|[a-z]:[\\/]|\\\\|~\/)/i;
const safeText = (value: string | null | undefined, max: number) =>
  value && !containsCredential(value) && !localPath.test(value) && !/[\r\n\x00-\x1f]/.test(value) ? text(value, max) : null;

export function statsAgentMetadata(
  agent: Pick<PaseoAgentListResult["entries"][number]["agent"], "provider" | "title"> & { cwd?: string; model?: string | null },
  project?: PaseoAgentListResult["entries"][number]["project"],
): StatsAgentMetadata {
  const cwdName = agent.cwd ? basename(agent.cwd.replaceAll("\\", "/")) : null;
  const projectKey = project?.projectKey;
  const key = projectKey && localPath.test(projectKey)
    ? "local:" + createHash("sha256").update(projectKey).digest("hex")
    : safeText(projectKey, 1024);
  return {
    provider: safeText(agent.provider, 1024) ?? undefined,
    model: safeText(agent.model, 1024) ?? undefined,
    projectKey: key ?? safeText(cwdName, 1024) ?? undefined,
    projectName: safeText(project?.projectName, 240) ?? safeText(cwdName, 240) ?? undefined,
    title: safeText(agent.title, 240) ?? undefined,
  };
}

function descriptor({ agent, project }: PaseoAgentListResult["entries"][number]): StatsDirectoryAgent {
  const metadata = statsAgentMetadata(agent, project);
  return { id: agent.id, createdAt: agent.createdAt, provider: metadata.provider ?? "unknown",
    model: metadata.model ?? null, parentAgentId: text(agent.labels?.["paseo.parent-agent-id"], 256),
    projectKey: metadata.projectKey ?? "unknown", projectName: metadata.projectName ?? "未知",
    status: agent.status, archivedAt: agent.archivedAt ?? null, title: metadata.title ?? null,
    requiresAttention: !!agent.requiresAttention, attentionReason: agent.attentionReason ?? null,
    pendingPermissions: agent.pendingPermissions?.length ?? 0, activeTurn: !!agent.activeTurn,
    contextUsed: count(agent.lastUsage?.contextWindowUsedTokens), contextMax: count(agent.lastUsage?.contextWindowMaxTokens),
  };
}

export class StatsDirectory {
  agents: StatsDirectoryAgent[] = [];
  truncated = false;
  digest = "empty";
  loaded = false;
  refreshedAt = -Infinity;
  private expiresAt = -Infinity;

  private pending: Promise<void> | null = null;
  private readonly now: () => number;
  constructor(now: () => number = Date.now) { this.now = now; }

  refresh(paseo: PaseoApi, force = false): Promise<void> {
    if (this.pending) return this.pending;
    if (!force && this.now() < this.expiresAt) return Promise.resolve();
    this.pending = this.walk(paseo).catch(() => { this.truncated = true; this.digest = "partial"; }).finally(() => {
      this.expiresAt = this.now() + 60_000;
      this.pending = null;
    });
    return this.pending;
  }

  private async walk(paseo: PaseoApi): Promise<void> {
    const refreshedAt = this.now();
    const deadline = performance.now() + 20_000;
    const agents = new Map<string, StatsDirectoryAgent>();
    const cursors = new Set<string>();
    let cursor: string | undefined, truncated = false;
    for (let page = 0; page < MAX_PAGES; page++) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let result: PaseoAgentListResult;
      try {
        result = await Promise.race([
          paseo.agents.list({ filter: { includeArchived: true, includeBackground: true, includeInternal: true },
            sort: [{ key: "created_at", direction: "desc" }], page: { limit: 200, ...(cursor ? { cursor } : {}) }, timeout: 15_000 }),
          new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("统计目录读取超时")), Math.max(0, deadline - performance.now())); (timer as unknown as { unref?: () => void }).unref?.(); }),
        ]);
      } finally { if (timer) clearTimeout(timer); }
      const descriptors = result.entries.map(descriptor);
      for (const agent of descriptors) agents.set(agent.id, agent);
      if (!result.pageInfo.hasMore) break;
      const next = result.pageInfo.nextCursor;
      if (!next || cursors.has(next) || page === MAX_PAGES - 1) { truncated = true; break; }
      cursors.add(next); cursor = next;
    }
    this.agents = [...agents.values()];
    this.truncated = truncated;
    this.loaded = true;
    this.refreshedAt = refreshedAt;
    this.digest = createHash("sha256").update(JSON.stringify([truncated, [...this.agents].sort((a, b) => a.id.localeCompare(b.id))])).digest("hex").slice(0, 20);
  }
}
