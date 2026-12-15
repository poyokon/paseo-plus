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
