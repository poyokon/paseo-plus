export type InlineSegment =
  | { kind: "text"; text: string }
  | { kind: "bold"; text: string }
  | { kind: "code"; text: string };

export type FormattedBlock =
  | { kind: "heading"; level: 1 | 2 | 3; text: string }
  | { kind: "bullet"; marker: string; badgeTone?: "danger" | "warning" | "info" | "muted"; text: string }
  | { kind: "kv"; label: string; value: string }
  | { kind: "code"; language: string; text: string }
  | { kind: "paragraph"; text: string };

export type GateChoice = {
  id: string;
  label: string;
  detail: string;
};

export type ParsedGateContent = {
  lead: string;
  choices: GateChoice[];
  tail: string;
};

const INLINE_OPTION = /^((?:选项|方案|方式|路径|策略|Option|Choice|Plan)\s*[A-Za-z0-9]+|[A-D]|[1-9])(?:\s*[：:]|\.\s+)\s*(.+)$/i;
const LINE_OPTION = /^\s*(?:[-*•]\s+)?((?:选项|方案|方式|路径|策略|Option|Choice|Plan)\s*[A-Za-z0-9]+)\s*[：:]\s*(.+)$/i;
const PRIORITY_LINE = /^(P[0-3])(?:\s+|[：:]\s*)(.+)$/;
const KV_LINE = /^([^\s：:()（）]{2,12})[：:]\s*(.+)$/;
const INLINE_TOKEN = /(`[^`\n]+`|\*\*[^*\n]+\*\*|https?:\/\/[^\s)）]+|\b[a-zA-Z_][a-zA-Z0-9_]*=[a-zA-Z0-9_.-]+\b|(?<![:/\w])(?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.[a-zA-Z]{1,6}(?::\d+(?:-\d+)?)?)/g;

const OPEN_BRACKETS = new Set(["(", "（", "[", "【"]);
const CLOSE_BRACKETS = new Set([")", "）", "]", "】"]);

function priorityTone(tag: string): "danger" | "warning" | "info" | "muted" {
  if (tag === "P0") return "danger";
  if (tag === "P1") return "warning";
  if (tag === "P2") return "info";
  return "muted";
}

function splitAtTopLevel(text: string, separators: ReadonlySet<string>): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (OPEN_BRACKETS.has(ch)) depth++;
    else if (CLOSE_BRACKETS.has(ch) && depth > 0) depth--;
    else if (depth === 0 && separators.has(ch)) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function parseInlineOptionGroup(inner: string): GateChoice[] | null {
  const rawParts = splitAtTopLevel(inner, new Set(["；", ";", "|"]))
    .map(part => part.trim())
    .filter(Boolean);
  if (rawParts.length < 2) return null;
  const choices: GateChoice[] = [];
  const seen = new Set<string>();
  for (const part of rawParts) {
    const match = INLINE_OPTION.exec(part);
    if (!match) return null;
    const label = match[1].replace(/\s+/g, " ").trim();
    const detail = match[2].trim();
    if (!detail || seen.has(label)) return null;
    seen.add(label);
    choices.push({ id: label, label, detail });
  }
  return choices;
}

function extractInlineParenthesizedChoices(text: string): ParsedGateContent | null {
  for (let i = 0; i < text.length; i++) {
    const open = text[i];
    if (open !== "（" && open !== "(") continue;
    let depth = 0;
    let end = -1;
    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (ch === "（" || ch === "(") depth++;
      else if (ch === "）" || ch === ")") {
        depth--;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }
    if (end <= i + 1) continue;
    const choices = parseInlineOptionGroup(text.slice(i + 1, end));
    if (!choices) continue;
    let lead = text.slice(0, i).trimEnd();
    let tail = text.slice(end + 1).trimStart();
    if (/^[。.；;]/.test(tail)) {
      const punct = tail[0];
      tail = tail.slice(1).trimStart();
      if (lead && !/[。！？.!?：:]$/.test(lead)) lead += punct === "；" || punct === ";" ? "。" : punct;
    }
    return { lead, choices, tail };
  }
  return null;
}

function extractMultilineChoices(text: string): ParsedGateContent | null {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let start = -1;
  let end = -1;
  const choices: GateChoice[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      if (start !== -1 && choices.length >= 2) break;
      continue;
    }
    const match = LINE_OPTION.exec(trimmed);
    if (match) {
      const label = match[1].replace(/\s+/g, " ").trim();
      const detail = match[2].trim();
      if (!seen.has(label) && detail) {
        if (start === -1) start = i;
        end = i;
        seen.add(label);
        choices.push({ id: label, label, detail });
        continue;
      }
    }
    if (start !== -1) {
      if (choices.length >= 2) break;
      start = -1;
      end = -1;
      choices.length = 0;
      seen.clear();
    }
  }

  if (choices.length < 2 || start === -1) return null;
  const lead = lines.slice(0, start).join("\n").trim();
  const tail = lines.slice(end + 1).join("\n").trim();
  return { lead, choices, tail };
}

export function extractGateChoices(text: string): ParsedGateContent {
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return { lead: "", choices: [], tail: "" };
  const lines = normalized.split("\n");
  let fence: { marker: string; containers: string[] } | undefined;
  let start = 0;
  for (let i = 0; i <= lines.length; i++) {
    let line = lines[i] ?? "";
    if (fence) {
      let matches = true;
      for (const prefix of fence.containers) {
        if (line.startsWith(prefix)) line = line.slice(prefix.length);
        else if (prefix.trim() === ">" && line.trimStart().startsWith(">")) line = line.trimStart().slice(1);
        else if (prefix.trim() !== ">" && line.startsWith(" ".repeat(prefix.length))) line = line.slice(prefix.length);
        else { matches = false; break; }
      }
      const end = line.trim();
      if (matches && end.startsWith(fence.marker) && /^(?:`+|~+)$/.test(end)) {
        fence = undefined;
        start = i + 1;
      }
      continue;
    }
    const containers: string[] = [];
    for (;;) {
      const prefix = /^\s*(?:> ?|(?:[-+*]|\d+[.)])\s+)/.exec(line)?.[0];
      if (!prefix) break;
      containers.push(prefix);
      line = line.slice(prefix.length);
    }
    const marker = /^(`{3,}|~{3,})/.exec(line.trimStart());
    if (!marker && i < lines.length) continue;
    const prose = lines.slice(start, i).join("\n");
    const group = extractInlineParenthesizedChoices(prose) ?? extractMultilineChoices(prose);
    if (group) return {
      lead: [...lines.slice(0, start), group.lead].join("\n").trim(),
      choices: group.choices,
      tail: [group.tail, ...lines.slice(i)].join("\n").trim(),
    };
    if (marker) fence = { marker: marker[1], containers };
  }
  return { lead: normalized, choices: [], tail: "" };
}

export function formatGateChoiceNote(choice: GateChoice): string {
  const prefix = /^[A-Za-z0-9]/.test(choice.label) ? `采用 ${choice.label}` : `采用${choice.label}`;
  return `${prefix}：${choice.detail}`;
}

function splitLongProse(line: string): string[] {
  if (line.length < 80) return [line];
  const sentences: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (OPEN_BRACKETS.has(ch)) depth++;
    else if (CLOSE_BRACKETS.has(ch) && depth > 0) depth--;
    else if (depth === 0 && (ch === "。" || ch === "！" || ch === "？")) {
      const piece = line.slice(start, i + 1).trim();
      if (piece) sentences.push(piece);
      start = i + 1;
    }
  }
  const rest = line.slice(start).trim();
  if (rest) sentences.push(rest);
  return sentences.length >= 2 ? sentences : [line];
}

export function parseFormattedBlocks(text: string): FormattedBlock[] {
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [];
  const lines = normalized.split("\n");
  const multiLine = lines.filter(line => line.trim().length > 0).length > 1;
  const blocks: FormattedBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed) {
      i++;
      continue;
    }

    const fence = /^```([^\s`]*)\s*$/.exec(trimmed);
    if (fence) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ kind: "code", language: fence[1] || "", text: codeLines.join("\n") });
      continue;
    }

    const heading = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (heading) {
      blocks.push({
        kind: "heading",
        level: heading[1].length as 1 | 2 | 3,
        text: heading[2].trim(),
      });
      i++;
      continue;
    }

    const unordered = /^[-*•]\s+(.+)$/.exec(trimmed);
    if (unordered) {
      const body = unordered[1].trim();
      const prio = PRIORITY_LINE.exec(body);
      if (prio) {
        blocks.push({ kind: "bullet", marker: prio[1], badgeTone: priorityTone(prio[1]), text: prio[2].trim() });
      } else {
        blocks.push({ kind: "bullet", marker: "•", text: body });
      }
      i++;
      continue;
    }

    const ordered = /^(\d+[.)])\s+(.+)$/.exec(trimmed);
    if (ordered) {
      blocks.push({ kind: "bullet", marker: ordered[1], text: ordered[2].trim() });
      i++;
      continue;
    }

    const prio = PRIORITY_LINE.exec(trimmed);
    if (prio) {
      blocks.push({ kind: "bullet", marker: prio[1], badgeTone: priorityTone(prio[1]), text: prio[2].trim() });
      i++;
      continue;
    }

    if (multiLine && !/^https?:\/\//i.test(trimmed)) {
      const kv = KV_LINE.exec(trimmed);
      if (kv && !kv[2].startsWith("//")) {
        blocks.push({ kind: "kv", label: kv[1], value: kv[2].trim() });
        i++;
        continue;
      }
    }

    for (const part of splitLongProse(trimmed)) {
      blocks.push({ kind: "paragraph", text: part });
    }
    i++;
  }

  return blocks;
}

export function parseInlineSegments(text: string): InlineSegment[] {
  if (!text) return [];
  const segments: InlineSegment[] = [];
  const pushText = (value: string) => {
    if (!value) return;
    const prev = segments.at(-1);
    if (prev?.kind === "text") prev.text += value;
    else segments.push({ kind: "text", text: value });
  };

  let lastIndex = 0;
  for (const match of text.matchAll(INLINE_TOKEN)) {
    const index = match.index ?? 0;
    if (index > lastIndex) pushText(text.slice(lastIndex, index));
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`") && token.length > 2) {
      segments.push({ kind: "code", text: token.slice(1, -1) });
    } else if (token.startsWith("**") && token.endsWith("**") && token.length > 4) {
      segments.push({ kind: "bold", text: token.slice(2, -2) });
    } else if (/^https?:\/\//i.test(token)) {
      pushText(token);
    } else {
      segments.push({ kind: "code", text: token });
    }
    lastIndex = index + token.length;
  }
  if (lastIndex < text.length) pushText(text.slice(lastIndex));
  return segments;
}
