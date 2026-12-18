import { createHash } from "node:crypto";
import type { FactoryRun, FactoryStartRunInput } from "../../shared/factory";

function trimOpt(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function canonicalize(value: unknown): unknown {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const next = canonicalize((value as Record<string, unknown>)[key]);
    if (next !== undefined) out[key] = next;
  }
  return out;
}

export function conversationLaunchKey(input: FactoryStartRunInput): string | null {
  const originAgentId = trimOpt(input.originAgentId);
  const originWorkspaceId = trimOpt(input.originWorkspaceId);
  if (!originAgentId || !originWorkspaceId) return null;
  const projectIds = input.projectIds?.map((id) => id.trim()).filter(Boolean);
  const normalized = canonicalize({
    originAgentId,
    originWorkspaceId,
    sourceAgentId: trimOpt(input.sourceAgentId) ?? originAgentId,
    projectId: trimOpt(input.projectId),
    projectIds: projectIds?.length ? projectIds : undefined,
    projectGroupId: trimOpt(input.projectGroupId),
    repoTargets: input.repoTargets?.length ? input.repoTargets : undefined,
    workspaceId: trimOpt(input.workspaceId),
    executionKindHint: input.executionKindHint ?? "git-code",
    title: trimOpt(input.title),
    prTitle: trimOpt(input.prTitle),
    requirement: input.requirement.trim(),
    baseBranch: trimOpt(input.baseBranch),
    previewEnvId: typeof input.previewEnvId === "string" ? input.previewEnvId.trim() : input.previewEnvId,
    stagingEnvId: typeof input.stagingEnvId === "string" ? input.stagingEnvId.trim() : input.stagingEnvId,
    autopilot: input.autopilot ?? false,
    autoMergePr: input.autoMergePr,
    stopAt: input.stopAt ?? "preview",
    approvedPlan: input.approvedPlan,
    skipPlanConfirm: input.skipPlanConfirm ?? true,
  });
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

export class ConversationLaunches {
  private readonly inFlight = new Map<string, Promise<FactoryRun>>();

  run(key: string | null, launch: () => Promise<FactoryRun>): Promise<FactoryRun> {
    if (!key) return launch();
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    let started: Promise<FactoryRun>;
    try {
      started = launch();
    } catch (error) {
      return Promise.reject(error);
    }
    const pending = started.finally(() => {
      if (this.inFlight.get(key) === pending) this.inFlight.delete(key);
    });
    this.inFlight.set(key, pending);
    return pending;
  }
}
