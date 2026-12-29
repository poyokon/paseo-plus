import type { AgentTimelineItem, ToolCallDetail } from "./paseo-types";
import { emptyStatsMetrics, type StatsMetrics, type StatsTool, type ToolKind } from "../../shared/observatory-stats";

export interface TurnStartItem {
  type: string;
  name?: unknown;
  callId?: unknown;
  agentMessage?: unknown;
  text?: unknown;
  detail?: unknown;
}

export function isTurnStart(item: TurnStartItem): boolean {
  if (item.type === "user_message") return true;
  if (item.type !== "tool_call") return false;
  if (item.agentMessage !== undefined && item.agentMessage !== null) return true;
  return item.name === "heartbeat" && typeof item.callId === "string" && item.callId.startsWith("paseo-system:");
}

const MAX_ITEM_LINES = 20_000;

function toolKind(detail: ToolCallDetail): ToolKind {
  switch (detail.type) {
    case "shell": case "read": case "plan": return detail.type;
    case "edit": case "write": return "edit";
    case "search": return detail.toolName === "web_search" ? "web" : "search";
    case "fetch": return "web";
    case "sub_agent": return "agent";
    default: return "other";
  }
}

function countLines(text: string | undefined, maximum: number): number {
  if (!text || maximum <= 0) return 0;
  let count = 0, start = 0;
  for (let index = 0; index < text.length; index++) {
    if (text[index] !== "\n" && text[index] !== "\r") continue;
    count++;
    if (count >= maximum) return maximum;
    if (text[index] === "\r" && text[index + 1] === "\n") index++;
    start = index + 1;
  }
  return count + (start < text.length ? 1 : 0);
}

const isBreak = (char: string) => char === "\r" || char === "\n";

function firstLine(text: string, start: number) {
  let end = start;
  while (end < text.length && !isBreak(text[end])) end++;
  const next = end === text.length ? end : end + (text.startsWith("\r\n", end) ? 2 : 1);
  return { value: text.slice(start, end), next };
}

function lastLine(text: string, end: number) {
  if (text[end - 1] === "\n") {
    end--;
    if (text[end - 1] === "\r") end--;
  } else if (text[end - 1] === "\r") end--;
  let start = end;
  while (start > 0 && !isBreak(text[start - 1])) start--;
  return { value: text.slice(start, end), start };
}

function blockLines(text: string) {
  const lines = text.split(/\r\n?|\n/, MAX_ITEM_LINES + 1);
  if (lines.length <= MAX_ITEM_LINES && lines.at(-1) === "") lines.pop();
  return lines;
}

function boundedMyers(before: string[], after: string[]) {
  const limit = 512, offset = limit + 1;
  if (Math.abs(before.length - after.length) > limit) return null;
  const furthest = new Int32Array(2 * limit + 3);
  let comparisons = 1_000_000;
  for (let edits = 0; edits <= limit; edits++) {
    for (let diagonal = -edits; diagonal <= edits; diagonal += 2) {
      const index = offset + diagonal;
      const insert = diagonal === -edits || (diagonal !== edits && furthest[index - 1] < furthest[index + 1]);
      let x = insert ? furthest[index + 1] : furthest[index - 1] + 1;
      let y = x - diagonal;
      while (x < before.length && y < after.length) {
        if (--comparisons < 0) return null;
        if (before[x] !== after[y]) break;
        x++; y++;
      }
      furthest[index] = x;
      if (x >= before.length && y >= after.length) {
        const removed = (edits + before.length - after.length) / 2;
        return { removed, added: edits - removed };
      }
    }
  }
  return null;
}

function editLines(before = "", after = "") {
  if (before === after) return { added: 0, removed: 0 };
  let left = 0, right = 0, oldEnd = before.length, newEnd = after.length;
  while (left < oldEnd && right < newEnd) {
    const a = firstLine(before, left), b = firstLine(after, right);
    if (a.value !== b.value) break;
    left = a.next; right = b.next;
  }
  while (oldEnd > left && newEnd > right) {
    const a = lastLine(before, oldEnd), b = lastLine(after, newEnd);
    if (a.value !== b.value) break;
    oldEnd = a.start; newEnd = b.start;
  }
  const oldBlock = blockLines(before.slice(left, oldEnd)), newBlock = blockLines(after.slice(right, newEnd));
  if (oldBlock.length && newBlock.length && Math.max(oldBlock.length, newBlock.length) <= MAX_ITEM_LINES) {
    const result = boundedMyers(oldBlock, newBlock);
    if (result) return result;
  }
  const removed = Math.min(oldBlock.length, MAX_ITEM_LINES);
  return { removed, added: Math.min(newBlock.length, MAX_ITEM_LINES - removed) };
}

function changedLines(detail: Extract<ToolCallDetail, { type: "edit" | "write" }>): { added: number; removed: number } {
  let added = 0, removed = 0;
  if (detail.type === "write") return { added: countLines(detail.content, MAX_ITEM_LINES), removed };
  if (!detail.unifiedDiff) return editLines(detail.oldString, detail.newString);
  const diff = detail.unifiedDiff;
  for (let start = 0; start < diff.length;) {
    if (diff[start] === "+" && !diff.startsWith("+++", start)) added++;
    else if (diff[start] === "-" && !diff.startsWith("---", start)) removed++;
    if (added + removed >= MAX_ITEM_LINES) break;
    const end = diff.indexOf("\n", start);
    if (end < 0) break;
    start = end + 1;
  }
  return { added, removed };
}

export function extractTurnContent(timeline: readonly AgentTimelineItem[]): { metrics: StatsMetrics; tools: StatsTool[] } {
  const metrics = emptyStatsMetrics(), tools = new Map<string, StatsTool>(), files = new Set<string>();
  for (const item of timeline) {
    switch (item.type) {
      case "user_message": metrics.userMessages++; break;
      case "assistant_message": metrics.assistantMessages++; break;
      case "error": metrics.errors++; break;
      case "notification": if (item.level === "error") metrics.errors++; break;
      case "compaction": if (item.status === "completed") metrics.compactions++; break;
      case "tool_call": {
        if (isTurnStart(item as TurnStartItem)) break;
        const detail = item.detail, kind = toolKind(detail), name = item.name.trim().slice(0, 160).trim();
        const failed = item.status === "failed" || (detail.type === "shell" && detail.exitCode != null && detail.exitCode !== 0);
        metrics.toolCalls++;
        if (failed) metrics.toolFailures++;
        if (kind === "shell") metrics.shellCalls++;
        if (kind === "web") metrics.webCalls++;
        if (kind === "agent") metrics.subagentCalls++;
        if (detail.type === "edit" || detail.type === "write") {
          const lines = changedLines(detail);
          metrics.edits++;
          metrics.linesAdded += lines.added;
          metrics.linesRemoved += lines.removed;
          if (detail.filePath) files.add(detail.filePath);
        }
        const key = JSON.stringify([name, kind]);
        let tool = tools.get(key);
        if (!tool) { tool = { name, kind, calls: 0, failures: 0 }; tools.set(key, tool); }
        tool.calls++;
        if (failed) tool.failures++;
        break;
      }
    }
  }
  metrics.filesChanged = files.size;
  return { metrics, tools: [...tools.values()] };
}
