export type FactoryCardMatch = {
  runId: string;
  before: string;
  after: string;
};

type MarkdownFence = {
  marker: string;
  indent: number;
  containers: ("quote" | number)[];
};

type ActiveFence =
  | { kind: "factory"; fence: MarkdownFence; lines: string[] }
  | { kind: "other"; fence: MarkdownFence };

const QUOTE_PREFIX = /^ {0,3}> ?/;
const LIST_CONTAINER_PREFIX = /^ {0,3}(?:[-+*]|\d{1,9}[.)]) {1,4}(?! )/;
const LIST_MARKER_PATTERN = /^( {0,3})([-+*]|\d{1,9}[.)])(?:( +)|[ \t]*$)/;
const FENCE_OPEN_PATTERN = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_PATTERN = /^ {0,3}(`+|~+)[ \t]*$/;
const SAFE_RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function openingFence(line: string): MarkdownFence | undefined {
  const containers: MarkdownFence["containers"] = [];
  let rest = line;
  for (;;) {
    const prefix = QUOTE_PREFIX.exec(rest) ?? LIST_CONTAINER_PREFIX.exec(rest);
    if (!prefix) break;
    containers.push(prefix[0].includes(">") ? "quote" : prefix[0].length);
    rest = rest.slice(prefix[0].length);
  }
  const match = FENCE_OPEN_PATTERN.exec(rest);
  if (!match || (match[2][0] === "`" && match[3].includes("`"))) {
    return undefined;
  }
  return { marker: match[2], indent: match[1].length, containers };
}

function stripContainers(line: string, fence: MarkdownFence): string | undefined {
  let rest = line;
  for (const container of fence.containers) {
    if (container === "quote") {
      const prefix = QUOTE_PREFIX.exec(rest)?.[0];
      if (!prefix || !rest.startsWith(prefix)) return undefined;
      rest = rest.slice(prefix.length);
      continue;
    }
    if (/^[ \t]*$/.test(rest)) {
      return "";
    }
    const prefix = " ".repeat(container);
    if (!rest.startsWith(prefix)) return undefined;
    rest = rest.slice(prefix.length);
  }
  return rest;
}

function fenceContent(line: string, fence: MarkdownFence): string | undefined {
  const content = stripContainers(line, fence);
  if (content === undefined) return undefined;
  let offset = 0;
  while (offset < fence.indent && content[offset] === " ") {
    offset += 1;
  }
  return content.slice(offset);
}

function closesFence(line: string, fence: MarkdownFence): boolean {
  const content = stripContainers(line, fence);
  if (content === undefined) return false;
  const marker = FENCE_CLOSE_PATTERN.exec(content)?.[1];
  return Boolean(marker && marker.startsWith(fence.marker));
}

function fenceInfoString(line: string, fence: MarkdownFence): string {
  return line.slice(fence.indent + fence.marker.length).trim();
}

function isChoicesFence(line: string, fence: MarkdownFence): boolean {
  const info = fenceInfoString(line, fence);
  if (!info) return false;
  const language = info.split(/\s+/)[0]?.toLowerCase();
  return language === "choices";
}

function isFactoryFence(line: string, fence: MarkdownFence): boolean {
  if (fence.marker !== "```") return false;
  return fenceInfoString(line, fence) === "factory";
}

function detectListItemIndent(line: string): number | null {
  const match = LIST_MARKER_PATTERN.exec(line);
  if (!match) return null;
  const base = match[1].length + match[2].length;
  const spaces = match[3]?.length ?? 0;
  if (spaces === 0 || spaces > 4) {
    return base + 1;
  }
  return base + spaces;
}

function countLeadingSpaces(line: string): number {
  let count = 0;
  while (count < line.length && line[count] === " ") {
    count += 1;
  }
  return count;
}

function trimBlankEdgeLines(lines: readonly string[]): string {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim().length === 0) {
    start += 1;
  }
  while (end > start && lines[end - 1].trim().length === 0) {
    end -= 1;
  }
  return lines.slice(start, end).join("\n");
}

function parseFactoryRunId(code: string): string | null {
  const trimmed = code.trim();
  if (!trimmed) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 1 || keys[0] !== "runId") {
    return null;
  }

  const runId = record.runId;
  if (typeof runId !== "string" || !SAFE_RUN_ID_PATTERN.test(runId)) {
    return null;
  }

  return runId;
}

export function parseFactoryCard(text: string): FactoryCardMatch | null {
  if (typeof text !== "string" || text.length === 0) {
    return null;
  }

  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const beforeLines: string[] = [];
  const afterLines: string[] = [];
  let activeFence: ActiveFence | null = null;
  let factoryCode: string | null = null;
  let factoryFenceCount = 0;
  let listIndent: number | null = null;

  const pushProseLine = (line: string) => {
    if (factoryFenceCount === 0) {
      beforeLines.push(line);
    } else {
      afterLines.push(line);
    }
  };

  for (const line of lines) {
    if (activeFence) {
      if (activeFence.kind === "factory") {
        if (closesFence(line, activeFence.fence)) {
          factoryCode = activeFence.lines.join("\n");
          activeFence = null;
        } else {
          activeFence.lines.push(fenceContent(line, activeFence.fence) ?? line);
        }
        continue;
      }

      if (closesFence(line, activeFence.fence)) {
        pushProseLine(line);
        activeFence = null;
        continue;
      }

      if (activeFence.fence.containers.length > 0 && fenceContent(line, activeFence.fence) === undefined) {
        activeFence = null;
      } else {
        pushProseLine(line);
        continue;
      }
    }

    const fence = openingFence(line);
    if (fence) {
      if (fence.containers.length === 0 && isChoicesFence(line, fence)) {
        return null;
      }

      if (fence.containers.length === 0 && listIndent !== null && fence.indent >= listIndent) {
        activeFence = {
          kind: "other",
          fence: {
            marker: fence.marker,
            indent: fence.indent - listIndent,
            containers: [listIndent],
          },
        };
        pushProseLine(line);
        continue;
      }

      if (fence.containers.length === 0) {
        listIndent = null;
        if (isFactoryFence(line, fence)) {
          factoryFenceCount += 1;
          if (factoryFenceCount > 1) {
            return null;
          }
          activeFence = { kind: "factory", fence, lines: [] };
          continue;
        }
      } else {
        const markerIndent = detectListItemIndent(line);
        if (markerIndent !== null) {
          listIndent = listIndent !== null && countLeadingSpaces(line) >= listIndent ? listIndent : markerIndent;
        } else if (QUOTE_PREFIX.test(line)) {
          listIndent = null;
        }
      }

      activeFence = { kind: "other", fence };
      pushProseLine(line);
      continue;
    }

    if (line.trim().length > 0) {
      const markerIndent = detectListItemIndent(line);
      if (markerIndent !== null) {
        listIndent = listIndent !== null && countLeadingSpaces(line) >= listIndent ? listIndent : markerIndent;
      } else if (listIndent !== null && countLeadingSpaces(line) < listIndent) {
        listIndent = null;
      }
    }

    pushProseLine(line);
  }

  if (activeFence?.kind === "factory" || factoryFenceCount !== 1 || factoryCode === null) {
    return null;
  }

  const runId = parseFactoryRunId(factoryCode);
  if (runId === null) {
    return null;
  }

  return {
    runId,
    before: trimBlankEdgeLines(beforeLines),
    after: trimBlankEdgeLines(afterLines),
  };
}
