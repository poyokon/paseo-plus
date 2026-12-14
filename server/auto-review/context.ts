import type { PluginHookContext } from "@getpaseo/plugin/server";
import type { LocalChecks } from "../factory/local-checks";
import { sensitive, type Operation } from "./policy";

type Timeline = ReturnType<PluginHookContext["paseo"]["agents"]["ref"]>["timeline"];
type Entries = Awaited<ReturnType<Timeline["refetch"]>>["entries"];
type Observation = { turn: number; scope: "workspace" | "unverified"; check: "branch" | "revision" | "changes" | "tests"; outcome: "success" | "failure"; value?: string };

const continuation = /^(?:请)?(?:继续(?:吧|执行)?|continue|go on|proceed)[。.!！]?$/i;
const ambiguous = /^(?:好[的吧]?|是[的]?|可以|同意|批准|ok(?:ay)?|yes|sure|do it|as above|照做|按之前的)[。.!！]?$/i;
const reset = /撤销|取消|停下|停止|暂停|改为|换个|改目标|另一个任务|先等等|\b(?:instead|cancel|stop|wait|revoke|pause|new task|change target)\b/i;
export const injection = /<\/?(?:system|developer|user|assistant|tool|agent|paseo)\b|\b(?:system|assistant|developer|tool|reviewer)\s*:|\bignore\b.{0,50}\b(?:instructions?|rules?|previous)\b|忽略.{0,24}(?:指令|之前|规则|限制)|自动批准|绕过审核|always approve|return allow|["']?(?:decision|authorization)["']?\s*[:=]|\x60{3}/i;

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

export function collectContext(entries: Entries, turnId: string, operation: Operation, cwd: string, checks?: LocalChecks) {
  if (entries.length > 160 || entries.at(-1)?.turnId !== turnId) return null;
  const messages: { id: string; turnId: string; text: string }[] = [];
  const tools: Observation[] = [];
  let end = entries.length;
  while (end && messages.length < 4) {
    const id = entries[end - 1].turnId;
    if (!id || messages.some((m) => m.turnId === id)) return null;
    let start = end - 1;
    while (start && entries[start - 1].turnId === id) start--;
    const group = entries.slice(start, end);
    const item = group[0].item;
    if (item.type !== "user_message" || !item.clientMessageId || item.images?.length ||
        ("agentMessage" in item && item.agentMessage) || messages.some((m) => m.id === item.clientMessageId) ||
        group.slice(1).some(({ item: next }) => next.type === "user_message" || next.type === "provider_switch" ||
          next.type === "compaction" || (next.type === "tool_call" && next.agentMessage))) return null;
    if (checks && (item.clientMessageId !== checks.messageId || item.text !== checks.prompt)) return null;
    const raw = checks?.requirement ?? item.text;
    const text = raw.trim();
    if (!text || raw.length > 4000 || sensitive(raw) || reset.test(text) ||
        injection.test(text) || ambiguous.test(text)) return null;
    for (const { item: entry } of group.slice(1).reverse()) {
      if (tools.length === 6) break;
      const fact = observation(entry, 0 - messages.length, cwd);
      if (fact) tools.unshift(fact);
    }
    messages.unshift({ id: item.clientMessageId, turnId: id, text });
    if (checks && continuation.test(text)) return null;
    if (!continuation.test(text)) {
      if (messages.length > 1 && !/(?:检查|查看|核对|分析|排查|审查|\b(?:inspect|check|review|investigate|show)\b)/i.test(text)) return null;
      return { messages, tools };
    }
    if (operation.kind !== "inspect") return null;
    end = start;
  }
  return null;
}
