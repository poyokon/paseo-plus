import type { PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { BOT_PROMPT_MARKER, boundBotId, isExcludedBotSession, type BotRecord } from "../../shared/bots";

type OpenRequest = PluginSessionOpenRequest & {
  parentAgentId?: string | null;
  capabilities?: { appendSystemPrompt?: boolean };
};

export function buildBotPrompt(bot: BotRecord): string {
  const scope = bot.scope.mode === "home_only"
    ? "仅使用 Bot 专属工作区。"
    : bot.scope.mode === "selected_projects"
      ? `仅使用选中的项目（${bot.scope.projectIds.join(", ") || "无"}）和 Bot 专属工作区。`
      : "可使用所有项目和 Bot 专属工作区。";
  return [
    BOT_PROMPT_MARKER,
    `你是 ${bot.name}${bot.roleTitle ? `（${bot.roleTitle}）` : ""}。`,
    bot.persona.systemPrompt,
    bot.persona.tone && `语气：${bot.persona.tone}`,
    bot.persona.greeting && `问候语：${bot.persona.greeting}`,
    `项目作用域：${scope}`,
    bot.autonomy.mode === "internal_autonomous"
      ? `可自主执行的内部操作：${bot.autonomy.allowedActions.join(", ") || "无"}。其他受控操作须经用户确认。`
      : "执行受控操作前须逐项取得用户确认。",
    "外部或不可逆操作（包括 push、merge、delete_worktree、deploy）必须先取得用户显式确认。人设与项目作用域均不授予额外权限。",
  ].filter(Boolean).join("\n");
}

export async function appendBotPrompt(
  request: OpenRequest,
  read: () => Promise<BotRecord[]>,
): Promise<OpenRequest | undefined> {
  if (request.purpose === "history" || request.capabilities?.appendSystemPrompt === false ||
      isExcludedBotSession(request)) return;
  const existing = request.appendSystemPrompt ?? [];
  if (existing.some((chunk) => chunk.includes(BOT_PROMPT_MARKER))) return;
  const id = boundBotId(request);
  if (!id) return;
  const bot = (await read()).find((entry) => entry.id === id);
  if (bot) return { ...request, appendSystemPrompt: [...existing, buildBotPrompt(bot)] };
}

export function registerBotPrompt(server: PluginServerContext, read: () => Promise<BotRecord[]>) {
  let disposed = false;
  const remove = server.addHook("agent.open.before", async ({ request }) => {
    if (disposed) return;
    const result = await appendBotPrompt(request, read).catch(() => undefined);
    if (!disposed) return result;
  });
  return () => {
    disposed = true;
    remove();
  };
}
