import type { PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import {
  QUICK_CHOICES_PROMPT_MARKER,
  QUICK_CHOICES_SYSTEM_PROMPT,
  quickChoicesSettings,
} from "../../shared/quick-choices";

const EXCLUDED_LABELS = [
  "paseo.parent-agent-id",
  "paseo.parent-server-id",
  "paseo-team-manager.role",
  "paseo-plus.factory-run",
  "paseo.schedule-id",
  "paseo.schedule-run",
  "observatory.role",
] as const;

type OpenRequestWithOptionalMeta = PluginSessionOpenRequest & {
  capabilities?: {
    appendSystemPrompt?: boolean;
  };
  parentAgentId?: string | null;
};

function isExcludedSession(request: OpenRequestWithOptionalMeta): boolean {
  if (request.purpose === "history" || request.background) {
    return true;
  }
  if (request.parentAgentId) {
    return true;
  }
  if (request.capabilities?.appendSystemPrompt === false) {
    return true;
  }
  if (request.labels && EXCLUDED_LABELS.some((key) => Boolean(request.labels[key]))) {
    return true;
  }
  return false;
}

export function registerQuickChoices(server: PluginServerContext): () => Promise<void> {
  const settings = server.registerSettings(quickChoicesSettings);
  let disposed = false;

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }) => {
    if (disposed) return;
    const meta = request as OpenRequestWithOptionalMeta;
    if (isExcludedSession(meta)) return;

    const existingPrompts = request.appendSystemPrompt ?? [];
    if (existingPrompts.some((chunk) => chunk.includes(QUICK_CHOICES_PROMPT_MARKER))) {
      return;
    }

    let enabled = false;
    try {
      const state = await settings.read();
      enabled = state.status === "ready" && state.values.autoInstructions;
    } catch {
      return;
    }
    if (disposed || !enabled) return;

    return {
      ...request,
      appendSystemPrompt: [...existingPrompts, QUICK_CHOICES_SYSTEM_PROMPT],
    };
  });

  return async () => {
    disposed = true;
    removeOpenHook();
  };
}
