import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  RICH_REPLY_PROMPT_MARKER,
  RICH_REPLY_SYSTEM_PROMPT,
  richReplySettings,
} from "../../shared/rich-reply";
import {
  isExcludedInteractiveSession,
  shouldSkipPromptAppend,
  type OpenRequestWithOptionalMeta,
} from "../session-open-guard";

export function registerRichReply(server: PluginServerContext): () => Promise<void> {
  const settings = server.registerSettings(richReplySettings);
  let disposed = false;

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }) => {
    if (disposed) return;
    const meta = request as OpenRequestWithOptionalMeta;
    if (isExcludedInteractiveSession(meta) || meta.capabilities?.appendSystemPrompt === false) {
      return;
    }

    if (shouldSkipPromptAppend(request, RICH_REPLY_PROMPT_MARKER)) {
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
      appendSystemPrompt: [...existingPrompts, RICH_REPLY_SYSTEM_PROMPT],
    };
  });

  return async () => {
    disposed = true;
    removeOpenHook();
  };
}
