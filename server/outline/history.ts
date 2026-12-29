import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { Turn } from "../../shared/outline";
import { userPrompt } from "../../shared/bot-messages";
import { extractClues } from "./clues";
import { todoText } from "../../shared/todo-text";
import { withAbort } from "../next-prompt/predictor";

export type Handle = ReturnType<PluginHandlerContext["paseo"]["agents"]["ref"]>;
export type Timeline = Handle["timeline"];
type Page = Awaited<ReturnType<Timeline["refetch"]>>;
type Message = Pick<Page["entries"][number], "seqStart" | "seqEnd" | "turnId" | "item">;

type IndexedTimeline = Timeline & {
  listPrompts?(): Promise<{ prompts: { seq: number; preview: string }[] }>;
};

export async function previewTurns(timeline: IndexedTimeline, signal: AbortSignal): Promise<Turn[] | undefined> {
  if (!timeline.listPrompts) return;
  try {
    const { prompts } = await withAbort(timeline.listPrompts(), signal);
    const truncatedHistory = prompts.some(({ preview }) => /^\s*<chat-history-summary>/.test(preview) &&
      !preview.includes("</chat-history-summary>"));
    if (truncatedHistory) return;
    return prompts.map(({ seq, preview }) => ({ seq, question: userPrompt(preview), answer: "" }));
  } catch {
    signal.throwIfAborted();
  }
}

export class History {
  cursor: Page["endCursor"] = null;
  private messages: Message[] = [];
  private projected: Turn[] = [];
  private clueList: string[] = [];
  active?: string;
  workspaceId?: string;
  approvals: string[] = [];
  private hints = new Map<number, string[]>();

  clues() { return this.clueList; }

  private collectClues() {
    const values = new Set<string>();
    for (const key of [...this.hints.keys()].sort((a, b) => b - a)) {
      for (const value of this.hints.get(key)!) values.add(value);
    }
    return [...values];
  }

  async read(timeline: Timeline, agentId: string, signal: AbortSignal) {
    const incremental = !!this.cursor;
    let cursor = this.cursor;
    let end = cursor;
    let active = this.active;
    let workspace = this.workspaceId;
    let approvals = this.approvals;
    const hints = new Map<number, string[]>();
    const updates: Message[] = [];
    for (;;) {
      const page: Page = await withAbort(timeline.refetch({ projection: "projected", limit: 200,
        direction: cursor ? incremental ? "after" : "before" : "tail", cursor: cursor ?? undefined }), signal);
      if (page.agentId !== agentId || page.error) throw new Error("时间线读取失败");
      if (cursor && (page.epoch !== cursor.epoch || page.reset || page.staleCursor || page.gap || page.retirements?.length)) {
        if (incremental) return false;
        throw new Error("时间线已变化");
      }
      if (!cursor || incremental) {
        end = page.endCursor ?? end;
        if (page.agent) {
          active = page.agent.activeTurn?.turnId;
          workspace = page.agent.workspaceId ?? undefined;
          approvals = page.agent.pendingPermissions?.map(item => item.title || item.name) ?? [];
        }
      }
      for (const entry of page.entries) {
        const { item, seqStart } = entry;
        if (item.type === "user_message" || item.type === "assistant_message") {
          updates.push(entry);
          hints.set(seqStart, extractClues(item.type === "user_message" ? userPrompt(item.text) : item.text));
        } else if (item.type === "tool_call" && item.detail) {
          const detail = item.detail;
          if ("filePath" in detail) hints.set(seqStart, [detail.filePath]);
          if (detail.type === "search") hints.set(seqStart, detail.filePaths ?? []);
          if (detail.type === "fetch") hints.set(seqStart, extractClues(detail.url));
        }
      }
      if (!(incremental ? page.hasNewer : page.hasOlder)) break;
      const next = incremental ? page.endCursor : page.startCursor;
      if (!next || (cursor && (incremental ? next.seq <= cursor.seq : next.seq >= cursor.seq))) throw new Error("游标异常");
      cursor = next;
    }
    signal.throwIfAborted();
    if (!incremental) {
      this.messages = [];
      this.projected = [];
      this.hints.clear();
    }
    for (const [seq, clues] of hints) {
      if (clues.length) this.hints.set(seq, clues);
      else this.hints.delete(seq);
    }
    if (hints.size || !incremental) this.clueList = this.collectClues();
    this.workspaceId = workspace;
    this.approvals = approvals;
    this.cursor = end;
    if (updates.length || this.active !== active) {
      this.active = active;
      updates.sort((a, b) => a.seqStart - b.seqStart);
      const first = updates[0]?.seqStart ?? Infinity;
      const offset = this.messages.findLastIndex(m => m.seqStart < first) + 1;
      const tail = new Map(this.messages.splice(offset).map(m => [m.seqStart, m]));
      for (const entry of updates) {
        const old = tail.get(entry.seqStart);
        if (!old || entry.seqEnd >= old.seqEnd) tail.set(entry.seqStart, entry);
      }
      for (const entry of [...tail.values()].sort((a, b) => a.seqStart - b.seqStart)) this.messages.push(entry);
      const resume = Math.max(0, this.projected.findLastIndex(turn => turn.seq < first));
      const seq = this.projected[resume]?.seq ?? 0;
      const start = this.messages.findLastIndex(m => m.seqStart < seq) + 1;
      this.projected = this.projected.slice(0, resume).concat(this.project(start));
    }
    return true;
  }

  turns() { return this.projected; }

  private project(start: number) {
    const result: Turn[] = [];
    let lastId: string | undefined;
    let answerId: string | undefined;
    let skip = false;
    for (const { item, seqStart, turnId } of this.messages.slice(start)) {
      const last = result.at(-1);
      if (item.type === "user_message") {
        const question = userPrompt(item.text);
        skip = !question.trim();
        if (skip) continue;
        if (last && turnId && lastId === turnId) {
          last.question += "\n" + question;
          last.answer = "";
        } else result.push({ seq: seqStart, question, answer: "" });
        lastId = turnId;
        answerId = undefined;
      } else if (!skip && item.type === "assistant_message" && last && (!lastId || !turnId || turnId === lastId)) {
        if (item.messageId && item.messageId === answerId) last.answer += item.text;
        else if (item.text.trim()) last.answer = item.text;
        answerId = item.messageId;
      }
    }
    for (const turn of result) turn.answer = todoText(turn.answer).trim();
    if (this.active && (!lastId || this.active === lastId) && result.length) result[result.length - 1].answer = "";
    return result;
  }
}
