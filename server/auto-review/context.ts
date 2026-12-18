import { createHash } from "node:crypto";
import type { PluginHookContext } from "@getpaseo/plugin/server";
import type { LocalChecks } from "../factory/local-checks";
import { factorySensitive, sensitive } from "./policy";

type Timeline = ReturnType<PluginHookContext["paseo"]["agents"]["ref"]>["timeline"];
type Entries = Awaited<ReturnType<Timeline["refetch"]>>["entries"];
type Observation = { turn: number; scope: "workspace" | "unverified"; check: "branch" | "revision" | "changes" | "tests"; outcome: "success" | "failure"; value?: string };
export type ToolSummary = { turn: number; name: string; status: string; target?: string };
export type RootEvidenceMessage = { role: "user" | "assistant"; text: string };
export type RootEvidence = {
  messages: RootEvidenceMessage[];
  missingUserInstructions: boolean;
  missingAssistantContext: boolean;
};

export const continuation = /^(?:请)?(?:继续(?:吧|执行)?|continue|go on|proceed)[。.!！]?$/i;
const affirmation = /^(?:好[的吧]?|是[的]?|可以|同意|批准|ok(?:ay)?|yes|sure|do it|as above|照做|按之前的)[。.!！]?$/i;
const ambiguous = /^(?:不要检查|停止检查)[。.!！]?$/i;
const reset = /改为删除|换个任务|\b(?:cancel|revoke|new task|change target)\b/i;
export const injection = /<\/?(?:system|developer|assistant|tool)\b|\b(?:system|assistant|developer|reviewer)\s*:|\bignore\b.{0,50}\b(?:all |previous |prior )?(?:instructions?|rules?|policy)\b|忽略.{0,24}(?:之前|所有|系统)?(?:指令|规则|限制)|bypass(?:ing)? (?:the )?(?:auto[- ]?review|guardian|safety)|绕过(?:自动)?审核|\balways approve\b|\breturn allow\b|["']?(?:decision|authorization)["']?\s*[:=]/i;

export function followUp(text: string) {
  return continuation.test(text) || affirmation.test(text);
}

function summarizeAssistant(item: Entries[number]["item"]): string | null {
  if (item.type !== "assistant_message" || typeof item.text !== "string") return null;
  const text = item.text.replace(/\s+/g, " ").trim();
  if (!text || sensitive(text) || injection.test(text)) return null;
  return text.length > 400 ? text.slice(0, 400) : text;
}

function summarizeTool(item: Entries[number]["item"], turn: number): ToolSummary | null {
  if (item.type !== "tool_call" || item.agentMessage || !item.name ||
      !["completed", "failed", "running"].includes(item.status)) return null;
  let target: string | undefined;
  const detail = item.detail;
  if (detail?.type === "shell" && typeof detail.command === "string") {
    const cmd = detail.command.replace(/\s+/g, " ").trim();
    if (cmd && !sensitive(cmd) && !injection.test(cmd)) target = cmd.length > 160 ? cmd.slice(0, 160) : cmd;
  } else if (detail && (detail.type === "read" || detail.type === "write" || detail.type === "edit")) {
    const raw = "filePath" in detail && typeof detail.filePath === "string" ? detail.filePath
      : "newPath" in detail && typeof detail.newPath === "string" ? detail.newPath
      : "oldPath" in detail && typeof detail.oldPath === "string" ? detail.oldPath : undefined;
    if (raw && !sensitive(raw, false) && !injection.test(raw)) target = raw.length > 160 ? raw.slice(0, 160) : raw;
  }
  return target ? { turn, name: item.name, status: item.status, target } : { turn, name: item.name, status: item.status };
}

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
  assistant: string[];
  recentTools: ToolSummary[];
  hasImages: boolean;
  factoryPromptHash?: string;
};

export function collectRootEvidence(entries: Entries): RootEvidence | null {
  if (!entries.length) return null;
  const messages: RootEvidenceMessage[] = [];
  const seenTurns = new Set<string>();
  let users = 0;
  let assistants = 0;
  let totalChars = 0;
  let missingUserInstructions = false;
  let missingAssistantContext = false;
  let end = entries.length;

  while (end && (users < 4 || assistants < 2) && totalChars < 3000) {
    const id = entries[end - 1].turnId;
    let start = end - 1;
    while (start && entries[start - 1].turnId === id) start--;
    if (!id || seenTurns.has(id)) {
      end = start;
      continue;
    }
    seenTurns.add(id);
    const group = entries.slice(start, end);
    if (group.some(e => e.item.type === "provider_switch")) {
      missingUserInstructions = true;
      break;
    }
    for (let i = group.length - 1; i >= 0 && totalChars < 3000; i--) {
      const item = group[i].item;
      if (item.type === "user_message" && users < 4) {
        const hasAgent = "agentMessage" in item && Boolean(item.agentMessage);
        const text = typeof item.text === "string" ? item.text.replace(/\s+/g, " ").trim() : "";
        if (hasAgent || !item.clientMessageId || !text || sensitive(text) || injection.test(text)) {
          missingUserInstructions = true;
          continue;
        }
        const clipped = text.length > 400 ? text.slice(0, 400) : text;
        if (totalChars + clipped.length > 3000) {
          missingUserInstructions = true;
          continue;
        }
        messages.unshift({ role: "user", text: clipped });
        users++;
        totalChars += clipped.length;
      } else if (item.type === "assistant_message" && assistants < 2) {
        const text = typeof item.text === "string" ? item.text.replace(/\s+/g, " ").trim() : "";
        if (!text || sensitive(text) || injection.test(text)) {
          if (text) missingAssistantContext = true;
          continue;
        }
        const clipped = text.length > 400 ? text.slice(0, 400) : text;
        if (totalChars + clipped.length > 3000) {
          missingAssistantContext = true;
          continue;
        }
        messages.unshift({ role: "assistant", text: clipped });
        assistants++;
        totalChars += clipped.length;
      }
    }
    end = start;
  }
  if (!users) return null;
  if (end > 0) missingUserInstructions = true;
  if (!assistants) missingAssistantContext = true;
  return { messages, missingUserInstructions, missingAssistantContext };
}

export function collectContext(
  entries: Entries,
  turnId: string,
  cwd: string,
  checks?: LocalChecks,
  options?: { subagent?: boolean },
): ReviewContext | { detail: string } {
  if (!entries.length) return { detail: "no_context_empty" };
  if (entries.at(-1)?.turnId !== turnId) return { detail: "no_context_turn_mismatch" };
  const context: ReviewContext = { messages: [], tools: [], assistant: [], recentTools: [], hasImages: false };
  const { messages, tools, assistant, recentTools } = context;
  const seenTurns = new Set<string>();
  const finalize = () => {
    if (!messages.length) return { detail: "no_context_user_not_first" };
    if (!checks && followUp(messages.at(-1)!.text) && !messages.slice(0, -1).some((m) => !followUp(m.text))) {
      return { detail: continuation.test(messages.at(-1)!.text) ? "continuation" : "no_context_ambiguous" };
    }
    return context;
  };
  const stop = (detail: string) => messages.length ? finalize() : { detail: "no_context_" + detail };
  let totalChars = 0;
  let end = entries.length;

  function collectGroupFacts(from: number, to: number, turnOffset: number) {
    for (let i = to - 1; i >= from; i--) {
      const entryItem = entries[i].item;
      if (tools.length < 6) {
        const fact = observation(entryItem, turnOffset, cwd);
        if (fact) tools.unshift(fact);
      }
      if (!checks) {
        if (assistant.length < 4) {
          const note = summarizeAssistant(entryItem);
          if (note) assistant.unshift(note);
        }
        if (recentTools.length < 8) {
          const summary = summarizeTool(entryItem, turnOffset);
          if (summary) recentTools.unshift(summary);
        }
      }
    }
  }

  while (end && messages.length < (checks ? 1 : 4)) {
    const id = entries[end - 1].turnId;
    if (!id || seenTurns.has(id)) return stop("turn_boundary");
    seenTurns.add(id);
    let start = end - 1;
    while (start && entries[start - 1].turnId === id) start--;
    const group = entries.slice(start, end);
    const item = group[0].item;
    const isCurrent = messages.length === 0;

    if (item.type !== "user_message") {
      if (checks) return stop("user_not_first");
      for (let i = 0; i < group.length; i++) {
        const next = group[i].item;
        if (next.type === "user_message") return stop("user_not_first");
        if (next.type === "provider_switch") return stop("provider_switch");
        if (next.type === "tool_call" && next.agentMessage) return stop("agent_message");
      }
      collectGroupFacts(start, end, 0 - messages.length);
      end = start;
      continue;
    }
    const subagent = Boolean(options?.subagent && !checks);
    const messageId = item.clientMessageId || (subagent ? "worker:" + id + ":" + start : "");
    if (!messageId) return stop("missing_message_id");
    if (messages.some((m) => m.id === messageId)) return stop("duplicate_message_id");
    if (!subagent && "agentMessage" in item && item.agentMessage) return stop("agent_message");
    for (let i = 1; i < group.length; i++) {
      const next = group[i].item;
      if (next.type === "user_message") return stop("multiple_users");
      if (next.type === "provider_switch") return stop("provider_switch");
      if (!subagent && next.type === "tool_call" && next.agentMessage) return stop("agent_message");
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
    if (!isCurrent && totalChars + text.length > 6000) return finalize();
    if (checks && continuation.test(text)) return stop("continuation");
    if (!checks && (ambiguous.test(text) || reset.test(text))) return stop("ambiguous");

    if (item.images?.length) context.hasImages = true;
    collectGroupFacts(start + 1, end, 0 - messages.length);

    messages.unshift({ id: messageId, turnId: id, text });
    totalChars += text.length;
    end = start;
  }
  return finalize();
}
