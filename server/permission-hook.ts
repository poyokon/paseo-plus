import type { PluginHookContext, PluginHookPayload, PluginServerContext } from "@getpaseo/plugin/server";

export type PermissionBeforeEvent = PluginHookPayload<"agent.permission.before">;

export type PermissionBeforeDecision =
  | { type: "allow" }
  | { type: "deny"; message?: string }
  | { type: "passthrough" };

export const MAX_PERMISSION_DENY_MESSAGE_LENGTH = 400;

export function sanitizeDenyMessage(message: string): string {
  let result = message
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (result.length > MAX_PERMISSION_DENY_MESSAGE_LENGTH) {
    result = result.slice(0, MAX_PERMISSION_DENY_MESSAGE_LENGTH);
  }
  if (result.length > 0) {
    const last = result.charCodeAt(result.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) {
      result = result.slice(0, -1);
    }
  }
  return result.trimEnd();
}

export type PermissionBeforeHandler = (
  payload: PermissionBeforeEvent,
  context: PluginHookContext,
) => Promise<PermissionBeforeDecision | void>;

type PermissionHookRegistrar = {
  addHook(name: "agent.permission.before", handler: PermissionBeforeHandler): () => void;
};

export function registerPermissionBeforeHook(
  server: PluginServerContext,
  handler: PermissionBeforeHandler,
): () => void {
  const registrar = server as unknown as PermissionHookRegistrar;
  return registrar.addHook("agent.permission.before", handler);
}
