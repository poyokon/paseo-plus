import type { NormalizedRichReplySpec, ReplyTone } from "../../shared/rich-reply";
import type { Tone } from "../ui/tokens";

export type RichReplyExpandedMap = Record<string, boolean>;

export function buildRichReplyStorageKey(
  agentId: string,
  messageId: string | undefined,
  timestamp: Date | number | string,
  fenceIndex: number,
): string {
  const scope = messageId ?? (timestamp instanceof Date ? timestamp.getTime() : timestamp);
  return `paseo-plus:rich-reply:${agentId}:${scope}:${fenceIndex}`;
}

export function createRichReplyExpandedState(spec: NormalizedRichReplySpec): RichReplyExpandedMap {
  const expanded: RichReplyExpandedMap = {};
  for (const section of spec.sections) {
    expanded[section.id] = !section.collapsed;
  }
  return expanded;
}

export function mergeRichReplyExpandedState(
  current: RichReplyExpandedMap,
  spec: NormalizedRichReplySpec,
): RichReplyExpandedMap {
  const next: RichReplyExpandedMap = { ...current };
  for (const section of spec.sections) {
    if (!Object.hasOwn(next, section.id)) {
      next[section.id] = !section.collapsed;
    }
  }
  return next;
}

export function toggleRichReplySection(
  state: RichReplyExpandedMap,
  spec: NormalizedRichReplySpec,
  sectionId: string,
): RichReplyExpandedMap {
  const section = spec.sections.find((candidate) => candidate.id === sectionId);
  if (!section) return state;
  const current = state[sectionId] ?? !section.collapsed;
  return { ...state, [sectionId]: !current };
}

export function areAllRichReplySectionsExpanded(
  state: RichReplyExpandedMap,
  spec: NormalizedRichReplySpec,
): boolean {
  if (spec.sections.length === 0) return true;
  return spec.sections.every((section) => state[section.id] ?? !section.collapsed);
}

export function setAllRichReplySectionsExpanded(
  spec: NormalizedRichReplySpec,
  expanded: boolean,
): RichReplyExpandedMap {
  const next: RichReplyExpandedMap = {};
  for (const section of spec.sections) {
    next[section.id] = expanded;
  }
  return next;
}

export function toUiTone(tone: ReplyTone): Tone {
  return tone === "neutral" ? "muted" : tone;
}

export function formatSectionMarkdown(
  body: string | undefined,
  items: readonly string[],
): string {
  const parts: string[] = [];
  if (body && body.trim().length > 0) {
    parts.push(body.trim());
  }
  if (items.length > 0) {
    const list = items.map((entry) => `- ${entry.replace(/\n/g, "\n  ")}`).join("\n");
    parts.push(list);
  }
  return parts.join("\n\n");
}

export function formatRawReplyFallbackMarkdown(code: string): string {
  const runs = code.match(/`+/g);
  const longest = runs ? Math.max(...runs.map((run) => run.length)) : 0;
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}reply\n${code}\n${fence}`;
}
