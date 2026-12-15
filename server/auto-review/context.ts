import { createHash } from "node:crypto";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import type { LocalChecks } from "../factory/local-checks";
import { factorySensitive, sensitive } from "./policy";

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

export type ReviewContext = {
  messages: { id: string; turnId: string; text: string }[];
  tools: Observation[];
  hasImages: boolean;
  factoryPromptHash?: string;
};

export function collectContext(entries: Entries, turnId: string, cwd: string, checks?: LocalChecks):
  ReviewContext | { detail: string } {
  if (!entries.length) return { detail: "no_context_empty" };
  if (entries.at(-1)?.turnId !== turnId) return { detail: "no_context_turn_mismatch" };
  const context: ReviewContext = { messages: [], tools: [], hasImages: false };
  const { messages, tools } = context;
  const stop = (detail: string) => messages.length ? context : { detail: "no_context_" + detail };
  let totalChars = 0;
  let end = entries.length;

  while (end && messages.length < (checks ? 1 : 4)) {
    const id = entries[end - 1].turnId;
    if (!id || messages.some((m) => m.turnId === id)) return stop("turn_boundary");
    let start = end - 1;
    while (start && entries[start - 1].turnId === id) start--;
    const group = entries.slice(start, end);
    const item = group[0].item;
    const isCurrent = messages.length === 0;

    if (item.type !== "user_message") return stop("user_not_first");
    const messageId = item.clientMessageId;
    if (!messageId) return stop("missing_message_id");
    if (messages.some((m) => m.id === messageId)) return stop("duplicate_message_id");
    if ("agentMessage" in item && item.agentMessage) return stop("agent_message");
    for (let i = 1; i < group.length; i++) {
      const next = group[i].item;
      if (next.type === "user_message") return stop("multiple_users");
      if (next.type === "provider_switch") return stop("provider_switch");
      if (next.type === "tool_call" && next.agentMessage) return stop("agent_message");
    }

    if (checks) {
      if (messageId !== checks.messageId) return stop("message_mismatch");
      const prompt = item.text.replace(/^\/plan(?:[ \t]+|\r?\n)/, "");
      if (checks.prompt) {
        if (prompt !== checks.prompt) return stop("prompt_mismatch");
      } else if (/^软件工厂｜[^｜\r\n]+｜[^\r\n]+｜轮次 (\S+)(?:\r?\n|$)/.exec(prompt)?.[1] !== checks.messageId) {
        return stop("round_mismatch");
      }
      if (!checks.prompt) context.factoryPromptHash = createHash("sha256").update(item.text).digest("hex");
    }
    const raw = checks ? checks.requirement : item.text;
    const text = raw.trim();
    if (!text) return stop("empty_instruction");
    if (raw.length > (checks ? 8000 : isCurrent ? 4000 : 2000)) return stop("instruction_length");
    if (checks?.stageId ? factorySensitive(raw) : sensitive(raw)) return stop("sensitive");
    if (injection.test(text)) return stop("injection");
    if (!isCurrent && totalChars + text.length > 6000) return context;
    if (checks && continuation.test(text)) return stop("continuation");
    if (!checks && (ambiguous.test(text) || reset.test(text))) return stop("ambiguous");

    if (item.images?.length) context.hasImages = true;
    for (let i = end - 1; i > start && tools.length < 6; i--) {
      const fact = observation(entries[i].item, 0 - messages.length, cwd);
      if (fact) tools.unshift(fact);
    }

    messages.unshift({ id: messageId, turnId: id, text });
    totalChars += text.length;
    end = start;
  }
  return context;
}
