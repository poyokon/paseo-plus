import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";

import { UPSTREAM_HELPER_LABEL, isUpstreamHelper } from "../shared/bots";

export const EXCLUDED_SESSION_LABELS = [
  UPSTREAM_HELPER_LABEL,
  "paseo.parent-agent-id",
  "paseo.parent-server-id",
  "paseo-team-manager.role",
  "paseo-plus.factory-run",
  "paseo.schedule-id",
  "paseo.schedule-run",
  "observatory.role",
] as const;

export type OpenRequestWithOptionalMeta = PluginSessionOpenRequest & {
  capabilities?: {
    tools?: boolean;
    disabledTools?: readonly string[];
    appendSystemPrompt?: boolean;
  };
  parentAgentId?: string | null;
  internal?: boolean;
};

export function isCodexProvider(provider: unknown): boolean {
  if (typeof provider !== "string") return false;
  const normalized = provider.trim().toLowerCase();
  return normalized === "codex" || normalized.startsWith("codex/");
}

export function isCodexResumeOpen(
  request: Pick<Partial<PluginSessionOpenRequest>, "provider" | "reason">,
): boolean {
  return Boolean(request.reason && request.reason !== "create") && isCodexProvider(request.provider);
}

export function hasPromptMarker(
  prompts: readonly string[] | undefined,
  marker: string,
): boolean {
  return Boolean(prompts?.some((chunk) => chunk.includes(marker)));
}

export function shouldSkipPromptAppend(
  request: Pick<Partial<PluginSessionOpenRequest>, "provider" | "reason" | "appendSystemPrompt">,
  marker: string,
): boolean {
  return isCodexResumeOpen(request) || hasPromptMarker(request.appendSystemPrompt, marker);
}

export function isExcludedInteractiveSession(request: OpenRequestWithOptionalMeta): boolean {
  if (isUpstreamHelper(request) || request.purpose === "history" || request.background || request.internal) {
    return true;
  }
  if (typeof request.parentAgentId === "string" && request.parentAgentId.trim().length > 0) {
    return true;
  }
  if (request.labels && EXCLUDED_SESSION_LABELS.some((key) => Boolean(request.labels[key]))) {
    return true;
  }
  return false;
}
