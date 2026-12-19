import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  QUICK_CHOICES_PROMPT_MARKER,
  QUICK_CHOICES_SYSTEM_PROMPT,
  quickChoicesSettings,
} from "../../shared/quick-choices";
import {
  isExcludedInteractiveSession,
  shouldSkipPromptAppend,
  type OpenRequestWithOptionalMeta,
} from "../session-open-guard";

export function registerQuickChoices(server: PluginServerContext): () => Promise<void> {
  const settings = server.registerSettings(quickChoicesSettings);
  let disposed = false;

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }) => {
    if (disposed) return;
    const meta = request as OpenRequestWithOptionalMeta;
    if (isExcludedInteractiveSession(meta) || meta.capabilities?.appendSystemPrompt === false) {
      return;
    }

    if (shouldSkipPromptAppend(request, QUICK_CHOICES_PROMPT_MARKER)) {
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

    const existingPrompts = request.appendSystemPrompt ?? [];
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
