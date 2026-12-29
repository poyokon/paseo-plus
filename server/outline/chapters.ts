import { redactHandoff } from "../../shared/bot-messages";
import type { ChapterHint, Outline, OutlineFooter, Turn } from "../../shared/outline";

const continuation = /^(?:好[的啊]?|行|可以|确认|继续(?:之前的工作|执行|吧)?|限额已经恢复。?\s*继续之前的工作|按(?:这个|这样|原计划)(?:做|开发|执行)|[我]?选择?\s*[A-Z](?:[：:].*)?|ok|yes|go ahead|continue)[。！.!\s]*$/i;

export function questionText(question: string) {
  const text = question.replace(/^\s*<chat-history-summary>[\s\S]*?<\/chat-history-summary>/, "").trim();
  return /^(?:\[软件工厂[｜|]|\[paseo-plus:|<chat-history-summary>)/.test(text) ? "" : text;
}

function excerpt(text: string, max: number) {
  const plain = redactHandoff(text.slice(0, 1200)).replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^[\s>#*-]+|[*`]+/gm, "").trim().split(/\n|(?<=[。！？!?])\s*|(?<=\.)\s+/)[0].trim();
  const chars = Array.from(plain);
  return chars.length <= max ? plain : chars.slice(0, max - 1).join("") + "…";
}

function groups(data: Outline) {
  const chapters: { seq: number; hint?: ChapterHint; turns: Turn[] }[] = [];
  let hint: ChapterHint | undefined;
  const hints = new Map(data.card?.chapters?.map(item => [item.start, item]));
  for (const turn of data.turns) {
    const question = questionText(turn.question);
    if (!question) continue;
    const previous = chapters.at(-1);
    const start = hints.get(turn.seq);
    const follow = !start && previous && ((hint && turn.seq <= hint.end) ||
      continuation.test(question) || previous.turns.at(-1)?.question === question);
    const item = question === turn.question ? turn : { ...turn, question };
    if (follow) previous.turns.push(item);
    else {
      hint = start;
      chapters.push({ seq: turn.seq, turns: [item], hint });
    }
  }
  return chapters;
}

export function chapterTurns(data: Outline, seq: number) {
  return groups(data).find(chapter => chapter.seq === seq)?.turns ?? [];
}

export function footerSnapshot(data: Outline, expanded: boolean): OutlineFooter {
  const chapters = groups(data);
  const title = (chapter: typeof chapters[number]) => chapter.hint?.title ?? (excerpt(chapter.turns[0].question, 18) || "会话提问");
  const latest = chapters.at(-1);
  return { agentId: data.agentId, title: latest ? title(latest) : "", count: chapters.length, error: data.error,
    chapters: expanded ? chapters.map(chapter => {
      const last = chapter.turns.at(-1)!;
      const summary = chapter.hint && last.seq <= chapter.hint.end ? chapter.hint.summary : excerpt(last.answer, 60);
      return { seq: chapter.seq, title: title(chapter), summary: summary || "等待回复" };
    }) : [] };
}
