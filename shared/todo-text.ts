import { closesFence, openingFence, parseJsonWithRepair, segmentMarkdownFences } from "./markdown-fence";

function cardText(code: string, kind: string) {
  const lines: string[] = [];
  function visit(value: unknown, depth = 0) {
    if (depth > 6 || !value) return;
    if (typeof value === "string") {
      if (value.trim()) lines.push(value.trim());
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
    } else if (typeof value === "object") {
      const fields = value as Record<string, unknown>;
      for (const field of ["title", "summary", "label", "description", "body", "text", "items", "sections",
        "callouts", "questions", "options", "footer"]) visit(fields[field], depth + 1);
    }
  }
  try {
    const data = parseJsonWithRepair(code);
    if (data && typeof data === "object") visit(data);
  } catch {
    return "［结构化内容不完整］";
  }
  return lines.join("\n") || (kind.startsWith("factory") ? "［工厂任务］" : "［结构化内容已略］");
}

export function todoText(text: string) {
  if (!text.includes("```") && !text.includes("~~~")) return text;
  const normalized = text.replace(/^(助手：|当前进展：|下一步：)(?=[ \t]*(?:`{3,}|~{3,}))/gm, "$1\n");
  const segments = segmentMarkdownFences(normalized, "complete", language =>
    language === "reply" || language === "choices" || language === "factory" || language === "factory-panel" ? language : null);
  return segments.map(part => part.kind === "text" ? part.text : cardText(part.code, part.kind)).join("\n");
}

export function todoExcerpt(text: string) {
  if (!text.includes("用户：") || (!text.includes("```") && !text.includes("~~~"))) return todoText(text);
  const parts: string[] = [];
  let lines: string[] = [];
  let user = false;
  let fence: ReturnType<typeof openingFence>;
  function flush() {
    const block = lines.join("\n");
    parts.push(user ? block : todoText(block));
    lines = [];
  }
  for (const line of text.split("\n")) {
    if (fence) {
      if (closesFence(line, fence)) fence = undefined;
    } else {
      const role = /^(用户|助手)：/.exec(line);
      if (role) {
        if (lines.length) flush();
        user = role[1] === "用户";
      }
      fence = openingFence(role ? line.slice(role[0].length) : line);
    }
    lines.push(line);
  }
  flush();
  return parts.join("\n");
}
