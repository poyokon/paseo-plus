export type MarkdownFence = {
  marker: string;
  indent: number;
  containers: ("quote" | number)[];
};

const quote = /^ {0,3}> ?/;

export function openingFence(line: string): MarkdownFence | undefined {
  const containers: MarkdownFence["containers"] = [];
  for (;;) {
    const prefix = quote.exec(line) ?? /^ {0,3}(?:[-+*]|\d{1,9}[.)]) {1,4}(?! )/.exec(line);
    if (!prefix) break;
    containers.push(prefix[0].includes(">") ? "quote" : prefix[0].length);
    line = line.slice(prefix[0].length);
  }
  const match = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match || (match[2][0] === "`" && match[3].includes("`"))) return;
  return { marker: match[2], indent: match[1].length, containers };
}

function stripContainers(line: string, fence: MarkdownFence) {
  for (const container of fence.containers) {
    const prefix = container === "quote" ? quote.exec(line)?.[0] : " ".repeat(container);
    if (!prefix || !line.startsWith(prefix)) return;
    line = line.slice(prefix.length);
  }
  return line;
}

export function fenceContent(line: string, fence: MarkdownFence) {
  const content = stripContainers(line, fence);
  if (content === undefined) return;
  let offset = 0;
  while (offset < fence.indent && content[offset] === " ") offset++;
  return content.slice(offset);
}

export function closesFence(line: string, fence: MarkdownFence) {
  const content = stripContainers(line, fence);
  if (content === undefined) return false;
  const marker = /^ {0,3}(`+|~+)[ \t]*$/.exec(content)?.[1];
  return !!marker && marker.startsWith(fence.marker);
}

export type MarkdownFencePhase = "streaming" | "complete";

export type MarkdownFenceSegment<K extends string> =
  | { kind: "text"; text: string; phase: MarkdownFencePhase }
  | { kind: K; code: string; complete: boolean; fenceIndex: number };

function fenceLanguage(line: string, fence: MarkdownFence): string | null {
  const info = line.slice(fence.indent + fence.marker.length).trim();
  if (!info) return null;
  const language = info.split(/\s+/)[0]?.toLowerCase();
  return language && language.length > 0 ? language : null;
}

export function segmentMarkdownFences<K extends string>(
  text: string,
  phase: MarkdownFencePhase,
  resolveKind: (language: string) => K | null,
): MarkdownFenceSegment<K>[] {
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const rawSegments: Array<
    | { type: "text"; text: string }
    | { type: "fence"; kind: K; code: string; complete: boolean; fenceIndex: number }
  > = [];
  let textLines: string[] = [];
  const fenceCounts = new Map<K, number>();
  let totalMatched = 0;
  let activeFence:
    | { matched: true; kind: K; fence: MarkdownFence; lines: string[]; fenceIndex: number }
    | { matched: false; fence: MarkdownFence }
    | null = null;

  const flushText = () => {
    if (textLines.length === 0) return;
    const joined = textLines.join("\n");
    textLines = [];
    if (joined.trim().length > 0) {
      rawSegments.push({ type: "text", text: joined.replace(/^\n+|\n+$/g, "") });
    }
  };

  for (const line of lines) {
    if (activeFence) {
      if (activeFence.matched) {
        if (closesFence(line, activeFence.fence)) {
          rawSegments.push({
            type: "fence",
            kind: activeFence.kind,
            code: activeFence.lines.join("\n"),
            complete: true,
            fenceIndex: activeFence.fenceIndex,
          });
          activeFence = null;
        } else {
          activeFence.lines.push(fenceContent(line, activeFence.fence) ?? line);
        }
        continue;
      }

      if (closesFence(line, activeFence.fence)) {
        textLines.push(line);
        activeFence = null;
        continue;
      }

      if (activeFence.fence.containers.length > 0 && fenceContent(line, activeFence.fence) === undefined) {
        activeFence = null;
      } else {
        textLines.push(line);
        continue;
      }
    }

    const fence = openingFence(line);
    if (fence) {
      if (fence.containers.length === 0) {
        const language = fenceLanguage(line, fence);
        const targetKind = language ? resolveKind(language) : null;
        if (targetKind !== null) {
          flushText();
          const fenceIndex = fenceCounts.get(targetKind) ?? 0;
          fenceCounts.set(targetKind, fenceIndex + 1);
          totalMatched += 1;
          activeFence = { matched: true, kind: targetKind, fence, lines: [], fenceIndex };
          continue;
        }
      }
      activeFence = { matched: false, fence };
    }

    textLines.push(line);
  }

  if (activeFence && activeFence.matched) {
    rawSegments.push({
      type: "fence",
      kind: activeFence.kind,
      code: activeFence.lines.join("\n"),
      complete: phase === "complete",
      fenceIndex: activeFence.fenceIndex,
    });
  } else {
    flushText();
  }

  if (totalMatched === 0) {
    return text.length > 0 ? [{ kind: "text", text, phase }] : [];
  }

  return rawSegments.map((segment, index): MarkdownFenceSegment<K> => {
    if (segment.type === "fence") {
      return {
        kind: segment.kind,
        code: segment.code,
        complete: segment.complete,
        fenceIndex: segment.fenceIndex,
      };
    }
    return {
      kind: "text",
      text: segment.text,
      phase: index < rawSegments.length - 1 ? "complete" : phase,
    };
  });
}

const MAX_JSON_REPAIR_LENGTH = 262_144;

function isJsonWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isAsciiAlnum(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

function isJsonValueStart(ch: string): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  if (code >= 48 && code <= 57) return true;
  return (
    ch === '"' ||
    ch === "{" ||
    ch === "[" ||
    ch === "-" ||
    ch === "t" ||
    ch === "f" ||
    ch === "n"
  );
}

function buildNextNonWhitespace(text: string): Int32Array {
  const len = text.length;
  const next = new Int32Array(len + 1);
  let pos = len;
  next[len] = len;
  for (let i = len - 1; i >= 0; i -= 1) {
    if (!isJsonWhitespace(text.charCodeAt(i))) {
      pos = i;
    }
    next[i] = pos;
  }
  return next;
}

function buildNextLineBreak(text: string): Int32Array {
  const len = text.length;
  const next = new Int32Array(len + 1);
  let pos = len;
  next[len] = len;
  for (let i = len - 1; i >= 0; i -= 1) {
    const code = text.charCodeAt(i);
    if (code === 10 || code === 13) {
      pos = i;
    }
    next[i] = pos;
  }
  return next;
}

function stripTrailingCommas(raw: string, nextNonWs: Int32Array): string {
  const out: string[] = [];
  let inString = false;
  let escaped = false;
  let changed = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inString) {
      out.push(ch);
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out.push(ch);
      continue;
    }

    if (ch === ",") {
      const after = nextNonWs[i + 1]!;
      if (after < raw.length && (raw[after] === "}" || raw[after] === "]")) {
        changed = true;
        continue;
      }
    }

    out.push(ch);
  }

  return changed ? out.join("") : raw;
}

function isContainerCloseValid(
  raw: string,
  nextNonWs: Int32Array,
  closeIndex: number,
  grandparent: "object" | "array" | undefined,
): boolean {
  const afterClose = nextNonWs[closeIndex + 1]!;
  if (grandparent === undefined) {
    return afterClose === raw.length;
  }
  if (afterClose >= raw.length) {
    return false;
  }
  const afterCh = raw[afterClose]!;
  return grandparent === "object"
    ? afterCh === "," || afterCh === "}"
    : afterCh === "," || afterCh === "]";
}

function isValidStringTerminator(
  raw: string,
  nextNonWs: Int32Array,
  quoteIndex: number,
  stack: readonly ("object" | "array")[],
  isKey: boolean,
): boolean {
  const j = nextNonWs[quoteIndex + 1]!;
  const next = j < raw.length ? raw[j]! : "";

  if (isKey) {
    return next === ":";
  }

  const parent = stack.length > 0 ? stack[stack.length - 1] : undefined;
  const grandparent = stack.length > 1 ? stack[stack.length - 2] : undefined;

  if (parent === undefined) {
    return j === raw.length;
  }

  if (parent === "object") {
    if (next === "}") {
      return isContainerCloseValid(raw, nextNonWs, j, grandparent);
    }
    if (next === ",") {
      const afterComma = nextNonWs[j + 1]!;
      const afterCh = afterComma < raw.length ? raw[afterComma]! : "";
      if (afterCh === '"') return true;
      if (afterCh === "}") {
        return isContainerCloseValid(raw, nextNonWs, afterComma, grandparent);
      }
      return false;
    }
    return false;
  }

  if (next === "]") {
    return isContainerCloseValid(raw, nextNonWs, j, grandparent);
  }
  if (next === ",") {
    const afterComma = nextNonWs[j + 1]!;
    const afterCh = afterComma < raw.length ? raw[afterComma]! : "";
    if (afterCh === "]") {
      return isContainerCloseValid(raw, nextNonWs, afterComma, grandparent);
    }
    return isJsonValueStart(afterCh);
  }
  return false;
}

function repairJsonPass(
  raw: string,
  nextNonWs: Int32Array,
  nextLineBreak: Int32Array,
  pairInnerQuotes: boolean,
): string {
  const out: string[] = [];
  const stack: Array<"object" | "array"> = [];
  let expectKey = false;
  let inString = false;
  let isKey = false;
  let escaped = false;
  let innerQuoteOpen = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;

    if (inString) {
      if (escaped) {
        out.push(ch);
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        out.push(ch);
        escaped = true;
        continue;
      }
      if (ch === '"') {
        const validTerminator = isValidStringTerminator(raw, nextNonWs, i, stack, isKey);
        if (!validTerminator) {
          out.push('\\"');
          if (pairInnerQuotes && !isKey) {
            if (innerQuoteOpen) {
              innerQuoteOpen = false;
            } else {
              const prevCode = i > 0 ? raw.charCodeAt(i - 1) : 0;
              const nextCode = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
              const isUnitQuote = isAsciiAlnum(prevCode) && isJsonWhitespace(nextCode);
              if (!isUnitQuote) {
                innerQuoteOpen = true;
              }
            }
          }
          continue;
        }

        if (pairInnerQuotes && !isKey && innerQuoteOpen) {
          const j = nextNonWs[i + 1]!;
          const afterDelim = j < raw.length ? nextNonWs[j + 1]! : raw.length;
          const closesAtBoundary =
            nextLineBreak[i + 1]! < afterDelim ||
            (stack.length <= 1 && (j >= raw.length || afterDelim >= raw.length));
          if (!closesAtBoundary) {
            out.push('\\"');
            innerQuoteOpen = false;
            continue;
          }
        }

        out.push('"');
        inString = false;
        isKey = false;
        innerQuoteOpen = false;
        expectKey = false;
        continue;
      }

      out.push(ch);
      continue;
    }

    if (ch === '"') {
      inString = true;
      isKey = expectKey && stack.length > 0 && stack[stack.length - 1] === "object";
      innerQuoteOpen = false;
      out.push(ch);
      continue;
    }

    if (ch === "{") {
      stack.push("object");
      expectKey = true;
      out.push(ch);
      continue;
    }

    if (ch === "[") {
      stack.push("array");
      expectKey = false;
      out.push(ch);
      continue;
    }

    if (ch === "}" || ch === "]") {
      if (stack.length > 0) {
        stack.pop();
      }
      expectKey = false;
      out.push(ch);
      continue;
    }

    if (ch === ":") {
      expectKey = false;
      out.push(ch);
      continue;
    }

    if (ch === ",") {
      const after = nextNonWs[i + 1]!;
      if (after < raw.length && (raw[after] === "}" || raw[after] === "]")) {
        continue;
      }
      expectKey = stack.length > 0 && stack[stack.length - 1] === "object";
      out.push(ch);
      continue;
    }

    out.push(ch);
  }

  return out.join("");
}

export function repairMalformedJson(raw: string): string {
  if (raw.length === 0 || raw.length > MAX_JSON_REPAIR_LENGTH) {
    return raw;
  }
  const nextNonWs = buildNextNonWhitespace(raw);
  const nextLineBreak = buildNextLineBreak(raw);
  return repairJsonPass(raw, nextNonWs, nextLineBreak, true);
}

export function parseJsonWithRepair(raw: string): unknown {
  let strictError: unknown;
  try {
    return JSON.parse(raw);
  } catch (error) {
    strictError = error;
  }

  if (raw.length === 0 || raw.length > MAX_JSON_REPAIR_LENGTH) {
    throw strictError;
  }

  const nextNonWs = buildNextNonWhitespace(raw);
  const withoutTrailingCommas = stripTrailingCommas(raw, nextNonWs);
  if (withoutTrailingCommas !== raw) {
    try {
      return JSON.parse(withoutTrailingCommas);
    } catch {
    }
  }

  const nextLineBreak = buildNextLineBreak(raw);
  const pairedRepair = repairJsonPass(raw, nextNonWs, nextLineBreak, true);
  if (pairedRepair !== raw) {
    try {
      return JSON.parse(pairedRepair);
    } catch {
    }
  }

  const structuralRepair = repairJsonPass(raw, nextNonWs, nextLineBreak, false);
  if (structuralRepair !== raw && structuralRepair !== pairedRepair) {
    return JSON.parse(structuralRepair);
  }

  throw strictError;
}
