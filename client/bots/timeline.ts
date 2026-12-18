import type { usePaseo } from "@getpaseo/plugin/client";
import { parseFactoryCard } from "../../shared/factory-card";
import { closesFence, openingFence } from "../../shared/markdown-fence";
import { parseChoicesBlock } from "../../shared/quick-choices";
import { segmentRichReplyMessage } from "../../shared/rich-reply";

export type BotHandle = ReturnType<ReturnType<typeof usePaseo>["agents"]["ref"]>;
type Page = Awaited<ReturnType<BotHandle["timeline"]["refetch"]>>;
export type TimelineEvent = Parameters<Parameters<BotHandle["timeline"]["subscribe"]>[0]>[0];
type Cursor = NonNullable<Page["startCursor"]>;
type Retirement = NonNullable<Page["retirements"]>[number];
type Entry = Page["entries"][number];
type Item = Entry["item"];

export type TimelineRow = Pick<Entry, "seqStart" | "seqEnd" | "item" | "timestamp" | "turnId">;
export type TimelinePage = Pick<Page, "epoch" | "startCursor" | "endCursor" | "hasOlder" | "entries" |
  "retirements" | "reset" | "staleCursor" | "gap">;
export type TimelineState = {
  epoch: string | null;
  retiredEpochs: readonly string[];
  generation: number;
  rows: readonly TimelineRow[];
  retirements: readonly Retirement[];
  start: Cursor | null;
  end: Cursor | null;
  hasOlder: boolean;
  needsRefetch: boolean;
  liveAssistantSeq: number | null;
};

export const emptyTimeline: TimelineState = {
  epoch: null, retiredEpochs: [], generation: 0, rows: [], retirements: [],
  start: null, end: null, hasOlder: false, needsRefetch: true, liveAssistantSeq: null,
};

function replaceEpoch(state: TimelineState, epoch: string): TimelineState {
  return {
    ...emptyTimeline, epoch, generation: state.generation + 1,
    retiredEpochs: state.epoch ? [...state.retiredEpochs, state.epoch] : state.retiredEpochs,
  };
}

function mergeRows(rows: readonly TimelineRow[], incoming: readonly TimelineRow[], retirements: readonly Retirement[]) {
  const merged = new Map(rows.map((row) => [row.seqStart, row]));
  for (const row of incoming) merged.set(row.seqStart, row);
  return [...merged.values()]
    .filter(({ seqStart }) => !retirements.some(({ retireFromSeq, seq }) => seqStart >= retireFromSeq && seqStart < seq))
    .sort((a, b) => a.seqStart - b.seqStart);
}

export function applyTimelinePage(
  state: TimelineState, page: TimelinePage, direction: "tail" | "before" | "after", generation: number,
): TimelineState {
  if (generation !== state.generation || state.retiredEpochs.includes(page.epoch)) return state;
  if (state.epoch && state.epoch !== page.epoch) state = replaceEpoch(state, page.epoch);
  const reset = direction !== "tail" && (page.reset || page.staleCursor || page.gap);
  if (reset) {
    return { ...emptyTimeline, epoch: page.epoch, generation: state.generation + 1, retiredEpochs: state.retiredEpochs };
  }
  const retirements = [...new Map([...state.retirements, ...(page.retirements ?? [])]
    .map((entry) => [entry.seq, entry])).values()];
  const changesStart = direction !== "after" || !state.start;
  return {
    ...state, epoch: page.epoch, retirements,
    rows: mergeRows(state.rows, page.entries, retirements),
    start: changesStart ? page.startCursor ?? state.start : state.start,
    end: direction === "before" ? state.end : page.endCursor ?? state.end,
    hasOlder: changesStart ? page.hasOlder : state.hasOlder,
    needsRefetch: direction === "before" && state.needsRefetch,
  };
}

export function applyTimelineEvent(state: TimelineState, envelope: TimelineEvent): TimelineState {
  const { event } = envelope;
  if (event.type === "subscription_restored") {
    return { ...state, generation: state.generation + 1, needsRefetch: true };
  }
  const epoch = "epoch" in event ? event.epoch : "epoch" in envelope ? envelope.epoch : undefined;
  if (epoch && state.retiredEpochs.includes(epoch)) return state;
  if (event.type === "replacement") {
    return state.epoch === epoch ? state : replaceEpoch(state, event.epoch);
  }
  if (epoch && state.epoch && state.epoch !== epoch) state = replaceEpoch(state, epoch);
  if (event.type === "rewind") {
    const retirements = [...state.retirements.filter((entry) => entry.seq !== event.seq), event];
    const live = state.liveAssistantSeq;
    return {
      ...state, epoch: event.epoch, retirements, rows: mergeRows(state.rows, [], retirements),
      liveAssistantSeq: live !== null && live >= event.retireFromSeq && live < event.seq ? null : live,
    };
  }
  if (event.type === "turn_completed" || event.type === "turn_failed" || event.type === "turn_canceled") {
    return { ...state, liveAssistantSeq: null };
  }
  if (event.type !== "timeline" || !epoch || !("seq" in envelope) || envelope.seq === undefined) return state;
  const seq = envelope.seq;
  if (state.rows.some((row) => seq >= row.seqStart && seq <= row.seqEnd) ||
      state.retirements.some((entry) => seq >= entry.retireFromSeq && seq < entry.seq)) return state;
  const row = { seqStart: seq, seqEnd: seq, item: event.item, timestamp: envelope.timestamp, turnId: event.turnId };
  return {
    ...state, epoch, rows: mergeRows(state.rows, [row], state.retirements),
    liveAssistantSeq: event.item.type === "assistant_message" ? seq : null,
  };
}

export function displayRows(rows: readonly TimelineRow[]): TimelineRow[] {
  const result: TimelineRow[] = [];
  const tools = new Map<string, number>();
  for (const row of rows) {
    const { item } = row;
    const previous = result.at(-1);
    if (item.type === "assistant_message" && previous?.item.type === "assistant_message" &&
        previous.seqEnd + 1 === row.seqStart && previous.turnId === row.turnId &&
        previous.item.messageId === item.messageId) {
      result[result.length - 1] = {
        ...previous, timestamp: row.timestamp, seqEnd: row.seqEnd,
        item: { ...item, text: previous.item.text + item.text },
      };
      continue;
    }
    if (item.type === "tool_call") {
      const key = JSON.stringify([row.turnId, item.callId]);
      const index = tools.get(key);
      if (index !== undefined) {
        result[index] = { ...result[index], item };
        continue;
      }
      tools.set(key, result.length);
    }
    result.push(row);
  }
  return result;
}

export type MessageSegment =
  | { kind: "text" | "shell"; text: string }
  | { kind: "factory"; runId: string }
  | { kind: "reply" | "choices"; code: string; complete: boolean; fenceIndex: number };

function shellSegments(text: string): MessageSegment[] {
  const result: MessageSegment[] = [];
  const lines = text.split("\n");
  let start = 0;
  for (let index = 0; index < lines.length; index++) {
    const fence = openingFence(lines[index]);
    if (!fence) continue;
    const end = lines.findIndex((line, position) => position > index && closesFence(line, fence));
    if (end < 0) break;
    if (!fence.containers.length && /^\s*(?:`{3,}|~{3,})\s*(?:sh|shell|bash|zsh|console)(?:\s|$)/i.test(lines[index])) {
      if (index > start) result.push({ kind: "text", text: lines.slice(start, index).join("\n") });
      result.push({ kind: "shell", text: lines.slice(index + 1, end).join("\n") });
      start = end + 1;
    }
    index = end;
  }
  if (start < lines.length) result.push({ kind: "text", text: lines.slice(start).join("\n") });
  return result.filter((part) => part.kind !== "text" || part.text.trim());
}

export function messageSegments(item: Item, streaming: boolean): MessageSegment[] {
  if (item.type === "user_message") return [{ kind: "text", text: item.text }];
  if (item.type !== "assistant_message") return [];
  return segmentRichReplyMessage(item.text, streaming ? "streaming" : "complete").flatMap((segment): MessageSegment[] => {
    if (segment.kind === "choices" && segment.complete && !parseChoicesBlock(segment.code).ok) {
      return [{ kind: "text", text: "\`\`\`choices\n" + segment.code + "\n\`\`\`" }];
    }
    if (segment.kind !== "text") return [segment];
    const match = parseFactoryCard(segment.text);
    return match
      ? [...shellSegments(match.before), { kind: "factory", runId: match.runId }, ...shellSegments(match.after)]
      : shellSegments(segment.text);
  });
}

export function latestActivity(...times: (string | null | undefined)[]): string | null {
  return times.reduce<string | null>((latest, time) =>
    time && Date.parse(time) > (latest ? Date.parse(latest) : -Infinity) ? time : latest, null);
}

export function hasUnread(lastReadAt: string | null, activityAt: string | null): boolean {
  return Boolean(activityAt && (!lastReadAt || Date.parse(activityAt) > Date.parse(lastReadAt)));
}

export function contextUsage(
  usage: { contextWindowUsedTokens?: number; contextWindowMaxTokens?: number } | null | undefined,
  threshold = 0.85,
) {
  const max = usage?.contextWindowMaxTokens;
  const used = usage?.contextWindowUsedTokens;
  if (max === undefined || !Number.isFinite(max) || max <= 0 || used === undefined || !Number.isFinite(used) || used < 0) return null;
  const ratio = used / max;
  return { ratio, percent: Math.round(ratio * 100), nearLimit: ratio >= threshold };
}

export function filterChatRows(rows: readonly TimelineRow[], hideToolCalls: boolean) {
  const visible: TimelineRow[] = [];
  let hiddenToolCount = 0;
  for (const entry of displayRows(rows)) {
    const kind = entry.item.type;
    if (kind === "tool_call") {
      if (hideToolCalls) {
        hiddenToolCount += 1;
        continue;
      }
      visible.push(entry);
      continue;
    }
    if (kind === "user_message" || kind === "assistant_message" || kind === "error" || kind === "notification") {
      visible.push(entry);
    }
  }
  return { rows: visible, hiddenToolCount };
}
