import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { PaseoApi, PaseoAgentListResult } from "./paseo-types";
import type { StatsDirectoryAgent } from "./stats-types";

const text = (value: string | null | undefined, max: number): string | null => value?.trim().slice(0, max) || null;
const count = (value: number | undefined): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
function descriptor({ agent, project }: PaseoAgentListResult["entries"][number]): StatsDirectoryAgent {
  const cwdName = basename(agent.cwd).slice(0, 1024);
  return { id: agent.id, createdAt: agent.createdAt, provider: text(agent.provider, 1024) ?? "unknown",
    model: text(agent.model, 1024), parentAgentId: text(agent.labels?.["paseo.parent-agent-id"], 256),
    projectKey: text(project?.projectKey, 1024) ?? (cwdName || "未知"), projectName: text(project?.projectName, 240) ?? (cwdName.slice(0, 240) || "未知"),
    status: agent.status, archivedAt: agent.archivedAt ?? null, title: text(agent.title, 240),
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
    for (let page = 0; page < 20; page++) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let result: PaseoAgentListResult;
      try {
        result = await Promise.race([
          paseo.agents.list({ filter: { includeArchived: true },
            sort: [{ key: "created_at", direction: "desc" }], page: { limit: 200, ...(cursor ? { cursor } : {}) }, timeout: 15_000 }),
          new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("统计目录读取超时")), Math.max(0, deadline - performance.now())); (timer as unknown as { unref?: () => void }).unref?.(); }),
        ]);
      } finally { if (timer) clearTimeout(timer); }
      const descriptors = result.entries.map(descriptor);
      for (const agent of descriptors) agents.set(agent.id, agent);
      if (!result.pageInfo.hasMore) break;
      const next = result.pageInfo.nextCursor;
      if (!next || cursors.has(next) || page === 19) { truncated = true; break; }
      cursors.add(next); cursor = next;
    }
    this.agents = [...agents.values()];
    this.truncated = truncated;
    this.loaded = true;
    this.refreshedAt = refreshedAt;
    this.digest = createHash("sha256").update(JSON.stringify([truncated, [...this.agents].sort((a, b) => a.id.localeCompare(b.id))])).digest("hex").slice(0, 20);
  }
}
