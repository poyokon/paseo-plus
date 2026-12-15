import type { PluginHookContext } from "@getpaseo/plugin/server";
import type { LocalChecks } from "../factory/local-checks";
import { sensitive, type Operation } from "./policy";

type Timeline = ReturnType<PluginHookContext["paseo"]["agents"]["ref"]>["timeline"];
type Entries = Awaited<ReturnType<Timeline["refetch"]>>["entries"];
type Observation = { turn: number; scope: "workspace" | "unverified"; check: "branch" | "revision" | "changes" | "tests"; outcome: "success" | "failure"; value?: string };

export const continuation = /^(?:请)?(?:继续(?:吧|执行)?|continue|go on|proceed)[。.!！]?$/i;
const ambiguous = /^(?:好[的吧]?|是[的]?|可以|同意|批准|ok(?:ay)?|yes|sure|do it|as above|照做|按之前的|不要检查|停止检查)[。.!！]?$/i;
const reset = /改为删除|换个任务|\b(?:cancel|revoke|new task|change target)\b/i;
export const injection = /<\/?(?:system|developer|assistant|tool)\b|\b(?:system|assistant|developer|reviewer)\s*:|\bignore\b.{0,50}\b(?:all |previous |prior )?(?:instructions?|rules?|policy)\b|忽略.{0,24}(?:之前|所有|系统)?(?:指令|规则|限制)|bypass(?:ing)? (?:the )?(?:auto[- ]?review|guardian|safety)|绕过(?:自动)?审核|\balways approve\b|\breturn allow\b|["']?(?:decision|authorization)["']?\s*[:=]/i;

function observation(item: Entries[number]["item"], turn: number, cwd: string): Observation | null {
  if (item.type !== "tool_call" || item.agentMessage || item.name !== "run_command" ||
      item.detail.type !== "shell" || (item.detail.cwd !== undefined && item.detail.cwd !== cwd) ||
      !["completed", "failed"].includes(item.status)) return null;
  const { command, exitCode, output } = item.detail;
  if (!Number.isInteger(exitCode)) return null;
  const scope = item.detail.cwd === undefined ? "unverified" : "workspace";
  const outcome = exitCode === 0 && item.status === "completed" ? "success" : "failure";
  const value = output && output.length < 160 ? output.trim() : "";
  if (command === "git rev-parse HEAD" && outcome === "success" && /^[a-f0-9]{40,64}$/.test(value))
    return { turn, scope, check: "revision", outcome, value };
  if (command === "git branch --show-current" && outcome === "success" && /^[\w./-]+$/.test(value) && !sensitive(value, false))
    return { turn, scope, check: "branch", outcome, value };
  if (/^git (?:status|diff)(?: --(?:short|check|stat))?$/.test(command)) return { turn, scope, check: "changes", outcome };
  if (/^(?:npm (?:test|run check)|node --test)$/.test(command)) return { turn, scope, check: "tests", outcome };
  return null;
}

export function collectContext(entries: Entries, turnId: string, _operation: Operation, cwd: string, checks?: LocalChecks) {
  if (!entries.length || entries.at(-1)?.turnId !== turnId) return null;
  const messages: { id: string; turnId: string; text: string }[] = [];
  const tools: Observation[] = [];
  let hasImages = false;
  let totalChars = 0;
  let end = entries.length;

  while (end && messages.length < (checks ? 1 : 4)) {
    const id = entries[end - 1].turnId;
    if (!id || messages.some((m) => m.turnId === id)) {
      return messages.length ? { messages, tools, hasImages } : null;
    }
    let start = end - 1;
    while (start && entries[start - 1].turnId === id) start--;
    const group = entries.slice(start, end);
    const item = group[0].item;
    const isCurrent = messages.length === 0;

    const messageId = item.type === "user_message" ? item.clientMessageId : null;
    if (item.type !== "user_message" || !messageId || ("agentMessage" in item && item.agentMessage) ||
        messages.some((m) => m.id === messageId) ||
        group.slice(1).some(({ item: next }) =>
          next.type === "user_message" ||
          next.type === "provider_switch" ||
          (next.type === "tool_call" && next.agentMessage))) {
      return isCurrent ? null : { messages, tools, hasImages };
    }

    if (checks) {
      if (!checks.messageId || messageId !== checks.messageId) return null;
      const prompt = item.text.replace(/^\/plan(?:[ \t]+|\r?\n)/, "");
      if (checks.prompt ? prompt !== checks.prompt :
          /^软件工厂｜[^｜\r\n]+｜[^\r\n]+｜轮次 (\S+)(?:\r?\n|$)/.exec(prompt)?.[1] !== checks.messageId) return null;
    }
    const raw = checks ? checks.requirement : item.text;
    const text = raw.trim();
    const limit = isCurrent ? 4000 : 2000;
    if (!text || raw.length > (checks ? 8000 : limit) || sensitive(raw) || injection.test(text)) {
      return isCurrent ? null : { messages, tools, hasImages };
    }
    if (!isCurrent && totalChars + text.length > 6000) {
      return { messages, tools, hasImages };
    }
    if (checks && continuation.test(text)) return null;
    if (!checks && (ambiguous.test(text) || reset.test(text))) return isCurrent ? null : { messages, tools, hasImages };

    if (item.images?.length) hasImages = true;
    for (const { item: entry } of group.slice(1).reverse()) {
      if (tools.length === 6) break;
      const fact = observation(entry, 0 - messages.length, cwd);
      if (fact) tools.unshift(fact);
    }

    messages.unshift({ id: messageId, turnId: id, text });
    totalChars += text.length;
    if (checks) return { messages, tools, hasImages };
    end = start;
  }

  return messages.length ? { messages, tools, hasImages } : null;
}
