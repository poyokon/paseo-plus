import { userPrompt } from "../../shared/bot-messages";

export interface ComposerKeyEvent {
  key: string;
  shiftKey?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

export function isImeComposing(event: { isComposing?: boolean; keyCode?: number }): boolean {
  return Boolean(event.isComposing) || event.keyCode === 229;
}

export function resolveEnterKey(event: ComposerKeyEvent, context: { submitOnEnter: boolean; running: boolean; canQueue: boolean }): "default" | "alternate" | null {
  if (isImeComposing(event)) return null;
  if (event.key !== "Enter" || !context.submitOnEnter || event.shiftKey) return null;
  if ((event.metaKey || event.ctrlKey) && context.running && context.canQueue) return "alternate";
  return "default";
}

export const MIN_INPUT_HEIGHT_WEB = 46;
export const MIN_INPUT_HEIGHT_NATIVE = 30;
const DEFAULT_MAX_INPUT_HEIGHT = 160;

export function resolveMaxInputHeight(windowHeight: number): number {
  if (!Number.isFinite(windowHeight) || windowHeight <= 0) return DEFAULT_MAX_INPUT_HEIGHT;
  return Math.max(DEFAULT_MAX_INPUT_HEIGHT, Math.floor(windowHeight * 0.5));
}

export function clampHeight(height: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, height));
}

export function appendDraftText(current: string, addition: string): string {
  if (!addition.trim()) return current;
  return current.trim() ? `${current.replace(/\s+$/, "")}\n\n${addition}` : addition;
}

export interface ContextUsage {
  percent: number;
  used: number;
  max: number;
  costUsd: number | null;
}

export function contextUsage(
  usage: { contextWindowMaxTokens?: number | null; contextWindowUsedTokens?: number | null; totalCostUsd?: number | null } | null | undefined,
): ContextUsage | null {
  const max = usage?.contextWindowMaxTokens;
  const used = usage?.contextWindowUsedTokens;
  if (typeof max !== "number" || typeof used !== "number" || !Number.isFinite(max) || max <= 0 || !Number.isFinite(used) || used < 0) return null;
  const cost = usage?.totalCostUsd;
  return { percent: (used / max) * 100, used, max, costUsd: typeof cost === "number" ? cost : null };
}

export function meterTone(percent: number): "danger" | "warning" | "normal" {
  const clamped = Math.max(0, Math.min(100, percent));
  if (clamped > 90) return "danger";
  if (clamped >= 70) return "warning";
  return "normal";
}

export function formatTokenCount(value: number): string {
  if (value >= 1_000_000) return `${Math.round(value / 1_000_000)}m`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
  return Math.round(value).toString();
}

export function ringRotations(percent: number): { right: number; left: number | null } {
  const p = Math.max(0, Math.min(100, percent)) / 100;
  return { right: 225 + 360 * Math.min(p, 0.5), left: p > 0.5 ? 360 * p - 135 : null };
}

export interface SlashCommand {
  name: string;
  description: string;
  argumentHint: string;
  kind?: "command" | "skill";
  aliases?: readonly string[];

  execution?: "immediate";
}

export interface SlashCommandRange {
  start: number;
  end: number;
  query: string;
  position: "start" | "inline";
}

export function commandQuery(text: string, cursor: number): SlashCommandRange | null {
  const before = text.slice(0, Math.max(0, Math.min(cursor, text.length)));
  const start = before.lastIndexOf("/");
  if (start < 0 || (start > 0 && !/\s/.test(before[start - 1]!))) return null;
  const query = before.slice(start + 1);
  if (/[\s"']/.test(query)) return null;
  return { start, end: before.length, query, position: start === 0 ? "start" : "inline" };
}

export function commandsAt(position: SlashCommandRange["position"], local: readonly SlashCommand[], provider: readonly SlashCommand[]): SlashCommand[] {
  return position === "inline" ? provider.filter((command) => command.kind === "skill") : withPluginCommands(local, provider);
}

export function withPluginCommands(plugin: readonly SlashCommand[], provider: readonly SlashCommand[]): SlashCommand[] {
  const taken = new Set<string>();
  for (const command of plugin) {
    taken.add(command.name.toLowerCase());
    for (const alias of command.aliases ?? []) taken.add(alias.toLowerCase());
  }
  return [...plugin, ...provider.filter((command) => !taken.has(command.name.toLowerCase()))];
}

export function filterCommands(commands: readonly SlashCommand[], query: string, limit = 50): SlashCommand[] {
  const q = query.toLowerCase();
  const exact: SlashCommand[] = [];
  const prefix: SlashCommand[] = [];
  const contains: SlashCommand[] = [];
  for (const command of commands) {
    const terms = [command.name, ...(command.aliases ?? [])].map((term) => term.toLowerCase());
    if (q && terms.includes(q)) exact.push(command);
    else if (terms.some((term) => term.startsWith(q))) prefix.push(command);
    else if (q && terms.some((term) => term.includes(q))) contains.push(command);
  }
  const byName = (a: SlashCommand, b: SlashCommand) => a.name.localeCompare(b.name);
  return [...exact.sort(byName), ...prefix.sort(byName), ...contains.sort(byName)].slice(0, limit);
}

export function applyCommand(text: string, range: SlashCommandRange, command: SlashCommand): { text: string; cursor: number } {
  const after = text.slice(range.end);
  const inserted = `/${command.name}${after ? "" : " "}`;
  return { text: text.slice(0, range.start) + inserted + after, cursor: range.start + inserted.length };
}

export function quoteMessage(text: string, role: "user" | "assistant"): string {
  if (!text.trim()) return "";
  if (text.length > 64_000) throw new Error("消息过长，请手动复制所需片段。");
  return `> ${role === "user" ? "你写道" : "Bot 回复"}:\n${text.replace(/\r\n?/g, "\n").split("\n").map((line) => `> ${line}`).join("\n")}\n\n`;
}

export function sentHistory(messages: readonly { role: string; text: string; pending?: boolean }[]) {
  const history: string[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== "user" || message.pending) continue;
    const text = userPrompt(message.text);
    if (text.trim() && history.at(-1) !== text) history.push(text);
  }
  return history;
}

export type RecallPosition = { index: number; items: string[] };

export function recallPrompt(key: ComposerKeyEvent & { altKey?: boolean; target?: unknown },
  text: string, position: RecallPosition | undefined, history: () => string[]) {
  if ((key.key !== "ArrowUp" && key.key !== "ArrowDown") || key.altKey || key.ctrlKey || key.shiftKey ||
      key.metaKey || isImeComposing(key)) return;
  const input = key.target as { selectionStart?: number; selectionEnd?: number } | undefined;
  if (input?.selectionStart !== input?.selectionEnd) return;
  const current = position && text === position.items[position.index] ? position : undefined;
  if (!current && (text || key.key === "ArrowDown")) return;
  const cursor = input?.selectionStart;
  if (text.includes("\n") && (cursor == null || (key.key === "ArrowUp"
    ? text.slice(0, cursor) : text.slice(cursor)).includes("\n"))) return;
  const items = current?.items ?? history();
  const index = (current?.index ?? -1) + (key.key === "ArrowUp" ? 1 : -1);
  if (index < 0) return { text: "", position: undefined };
  if (index < items.length) return { text: items[index], position: { items, index } };
}
