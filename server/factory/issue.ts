import { closesFence, fenceContent, openingFence } from "../../shared/markdown-fence";
import { execCommand } from "@getpaseo/plugin/server";
import type {
  FactoryIssuePlatform,
  FactoryIssueTrackerMode,
  FactoryRepoVisibility,
  FactoryRun,
} from "../../shared/factory";
import { redactSecrets } from "../next-prompt/predictor";

export type IssueCommandRunner = (
  command: string,
  args: string[],
  cwd: string,
) => Promise<{ stdout: string; stderr: string }>;

export type ParsedGitRemote = {
  protocol?: "http:" | "https:";
  host: string;
  owner: string;
  repo: string;
  slug: string;
  platform: FactoryIssuePlatform;
};

export type DetectedIssueTarget = ParsedGitRemote & {
  visibility: FactoryRepoVisibility;
};

export type CreatedIssue = {
  platform: FactoryIssuePlatform;
  number: number;
  url: string | null;
  visibility: FactoryRepoVisibility;
};

const defaultRunner: IssueCommandRunner = (command, args, cwd) =>
  execCommand(command, args, { cwd, timeout: 15_000 });

export function parseGitRemote(remoteUrl: string): ParsedGitRemote | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;
  let host = "";
  let protocol: ParsedGitRemote["protocol"];
  let path = "";
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(trimmed);
  if (scp && !trimmed.includes("://")) {
    host = scp[1];
    path = scp[2];
  } else {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:") protocol = "http:";
      host = /^https?:$/.test(parsed.protocol) ? parsed.host : parsed.hostname;
      path = parsed.pathname;
    } catch {
      return null;
    }
  }
  const normalized = path.replace(/^\/+/, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  const parts = normalized.split("/").filter(Boolean);
  if (!host || parts.length < 2) return null;
  const repo = parts[parts.length - 1];
  const owner = parts.slice(0, -1).join("/");
  const platform: FactoryIssuePlatform = host.toLowerCase() === "github.com" ? "github" : "gitea";
  return { ...(protocol ? { protocol } : {}), host, owner, repo, slug: `${owner}/${repo}`, platform };
}

export type IssueDraftInput = {
  title?: string | null;
  body?: string | null;
  summary?: string | null;
};

const LOCAL_PATH_PATTERN = /(?:\/(?:Users|Volumes|home)\/[^\s"'`<>)\]]+|[A-Za-z]:\\Users\\[^\s"'`<>)\]]+)/g;
const PRIVATE_IP_PATTERN = /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g;
const ATTRIBUTION_LINE_PATTERN = /^\s*(?:Created by Paseo Software Factory\b.*|Co-Authored-By:\s*.*|Generated (?:by|with)\s+(?:AI|Claude|Codex|Gemini|Antigravity|Paseo)\b.*)$/gim;

const CREDENTIAL_HEADER = /\b_*((?:set-)?cookie|(?:proxy-)?authorization|(?:x-)?(?:api-key|auth-token|access-token|csrf-token|session-token)|private-token|x-amz-security-token)["'`*_~ \t]*[:：][ \t]*/i;

function checkInlineCredential(text: string) {
  if (/[<>]|&(?:#\d+|#x[\da-f]+|\w+);/i.test(text) || !hasCredentialValue(text)) {
    throw new Error("无法确认认证信息边界，已停止建单，请人工核对草稿");
  }
  const stack: string[] = [];
  for (const match of text.matchAll(/`+|\*+|_+|~+/g)) {
    const marker = match[0];
    const index = match.index;
    if (marker[0] === "_" && /\w/.test(text[index - 1] ?? "") && /\w/.test(text[index + marker.length] ?? "")) continue;
    if (stack.at(-1) === marker) stack.pop();
    else stack.push(marker);
  }
  if (stack.length) throw new Error("认证字段的行内修饰未闭合，已停止建单，请人工核对草稿");
}

function hasCredentialValue(text: string) {
  const plain = text.replace(/[`*_~"']/g, "").trim();
  return /[\p{L}\p{N}]/u.test(plain) &&
    !/^[^\p{L}\p{N}]*(?:Basic|Bearer|Token|Digest|Negotiate|Cookie|Set-Cookie|NTLM|OAuth|ApiKey)[^\p{L}\p{N}]*$/iu.test(plain);
}

function redactHeaders(text: string) {
  const lines = text.replace(/\r\n?/g, "\n")
    .replace(/("[\w-]+")[ \t]*\n[ \t]*:/g, (match, key) => CREDENTIAL_HEADER.test(key + ":") ? key + ":" : match)
    .split("\n");
  const result: string[] = [];
  const unquote = (line: string) => line.replace(/^\s*(?:>\s*)*/, "").trim();
  const hardBreak = /\\[ \t]*$| {2}$/;
  const uncertain = () => { throw new Error("无法确认认证信息边界，已停止建单，请人工核对草稿"); };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const header = CREDENTIAL_HEADER.exec(line);
    if (!header) {
      if (/\[REDACTED HEADER\]\s*$/.test(line) && /^(?:Basic|Bearer|Token|Digest|Negotiate|Cookie)\b|^(?:`{3,}|~{3,})/i
        .test(unquote(lines[i + 1] ?? ""))) uncertain();
      result.push(line);
      continue;
    }
    if (hardBreak.test(line)) uncertain();
    const before = line.slice(0, header.index);
    const prefix = before.replace(/["'`*_~]+$/, "");
    result.push(prefix + "[REDACTED HEADER]");
    let value = line.slice(header.index + header[0].length).trim();
    const opening = before.slice(prefix.length).replace(/["']/g, "") + (header[0].match(/^_+/)?.[0] ?? "");
    const closing = [...opening].reverse().join("");
    const key = header[0].trimEnd().slice(0, -1).trimEnd();
    if (closing && !key.endsWith(closing)) {
      if (value.startsWith(closing)) value = value.slice(closing.length).trim();
      else if (value.endsWith(closing)) value = value.slice(0, -closing.length).trim();
      else uncertain();
    }
    if (!value) value = lines[++i] ?? "";
    if (!value || CREDENTIAL_HEADER.test(value)) uncertain();
    const fence = openingFence(value);
    if (fence) {
      let complete = false;
      while (++i < lines.length && !closesFence(lines[i], fence)) {
        const content = fenceContent(lines[i], fence);
        if (content === undefined) return uncertain();
        complete ||= hasCredentialValue(content);
      }
      if (i === lines.length || !complete) uncertain();
      continue;
    }
    if (hardBreak.test(value)) uncertain();
    value = unquote(value);
    if (/^(?:`{3,}|~{3,})/.test(value)) uncertain();
    if (value !== "[REDACTED]" && (/^(?:\{|\[|[|>])/.test(value) ||
        /^"(?:[^"\\]|\\.)*$/.test(value) || /^'(?:[^'\\]|\\.)*$/.test(value))) uncertain();
    checkInlineCredential(value);
    while (i + 1 < lines.length) {
      const next = lines[i + 1].replace(/^(?:[ \t]*> ?)+/, "");
      if (!next.trim() || CREDENTIAL_HEADER.test(next) || /^\s*(?:[}\]]|#{1,6} |`{3}|~{3})/.test(next)) break;
      if (/^\s*"[^"]+"\s*:/.test(next)) break;
      if (!/^[ \t]/.test(next) && !(/cookie/i.test(header[1]) && /^;?\s*[-\w.]+\s*=/.test(next))) break;
      if (hardBreak.test(next)) uncertain();
      checkInlineCredential(next);
      i++;
    }
  }
  return result.join("\n");
}

export function sanitizePublicIssueText(text: string): string {
  return redactSecrets(redactHeaders(text))
    .replace(/\[REDACTED\]\]+/g, "[REDACTED]")
    .replace(ATTRIBUTION_LINE_PATTERN, "")
    .replace(LOCAL_PATH_PATTERN, "[local-path]")
    .replace(PRIVATE_IP_PATTERN, "[private-ip]")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function echoesRawPrompt(candidate: string, requirement: string): boolean {
  const text = normalizeWhitespace(candidate);
  if (!text) return false;
  const firstLine = requirement.trim().split(/\r?\n/)[0];
  for (const source of [requirement, sanitizePublicIssueText(requirement), firstLine, sanitizePublicIssueText(firstLine)]) {
    const raw = normalizeWhitespace(source);
    if (!raw) continue;
    if (text === raw || (raw.length >= 24 && text.includes(raw))) return true;
  }
  return false;
}

function firstCleanClause(text: string, maxLength = 80): string {
  const single = sanitizePublicIssueText(text)
    .replace(/^#+\s*/, "")
    .replace(/^[-*]\s*(?:\[[ xX]\]\s*)?/, "")
    .split(/\r?\n/)[0]
    ?.trim() ?? "";
  const sentence = single.split(/[。！？!?\n]/)[0]?.trim() || single;
  if (sentence.length <= maxLength) return sentence;
  return sentence.slice(0, maxLength - 1).trimEnd() + "…";
}

function deriveIssueTitle(run: FactoryRun, draft?: IssueDraftInput): string {
  const fromDraft = draft?.title && !echoesRawPrompt(draft.title, run.requirement)
    ? firstCleanClause(draft.title, 100) : "";
  if (fromDraft && !echoesRawPrompt(fromDraft, run.requirement)) return fromDraft;

  const explicitTitle = run.title.trim();
  if (explicitTitle && !echoesRawPrompt(explicitTitle, run.requirement)) {
    const cleaned = firstCleanClause(explicitTitle, 100);
    if (cleaned) return cleaned;
  }

  const fromSummary = firstCleanClause(draft?.summary ?? run.stages.find(s => s.id === "intake")?.summary ?? "", 80);
  if (fromSummary && !echoesRawPrompt(fromSummary, run.requirement)) return fromSummary;

  const firstCriterion = run.acceptanceCriteria
    .map(item => firstCleanClause(item, 80))
    .find(item => item && !echoesRawPrompt(item, run.requirement));
  if (firstCriterion) return firstCriterion;

  const project = sanitizePublicIssueText(run.projectName || "Project");
  return `${project}: task tracking`;
}

export function formatIssueDraft(run: FactoryRun, draft?: IssueDraftInput): { title: string; body: string } {
  const title = deriveIssueTitle(run, draft);
  const criteria = run.acceptanceCriteria
    .map(item => sanitizePublicIssueText(item))
    .filter(item => item && !echoesRawPrompt(item, run.requirement));
  const draftBody = sanitizePublicIssueText(draft?.body ?? "");
  if (draftBody && !echoesRawPrompt(draftBody, run.requirement)) {
    const hasCriteriaSection = /##\s*(?:Acceptance Criteria|验收标准)/i.test(draftBody);
    const body = criteria.length && !hasCriteriaSection
      ? [draftBody, "", "## Acceptance Criteria", "", ...criteria.map(item => `- [ ] ${item}`)].join("\n")
      : draftBody;
    return { title, body };
  }

  const sections: string[] = [];
  const summary = sanitizePublicIssueText(draft?.summary ?? run.stages.find(s => s.id === "intake")?.summary ?? "");
  if (summary && !echoesRawPrompt(summary, run.requirement)) {
    sections.push("## Summary", "", summary);
  }
  if (criteria.length) {
    if (sections.length) sections.push("");
    sections.push("## Acceptance Criteria", "", ...criteria.map(item => `- [ ] ${item}`));
  }
  if (!sections.length) {
    sections.push("## Summary", "", title);
  }
  return { title, body: sections.join("\n") };
}

export function ensureClosesClause(prBody: string | null, issueNumber: number | null): string | null {
  if (!issueNumber) return prBody;
  const text = (prBody ?? "").trim();
  const pattern = new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s+#${issueNumber}\\b`, "i");
  if (pattern.test(text)) return text;
  return text ? `${text}\n\nCloses #${issueNumber}` : `Closes #${issueNumber}`;
}

function parseIssueUrlAndNumber(output: string): { number: number; url: string | null } | null {
  const urlMatch = /https?:\/\/[^\s"'<>]+\/issues\/(\d+)/i.exec(output);
  if (urlMatch) {
    return { number: Number(urlMatch[1]), url: urlMatch[0] };
  }
  const jsonText = output.trim();
  if (jsonText.startsWith("{")) {
    try {
      const parsed = JSON.parse(jsonText) as Record<string, unknown>;
      const num = typeof parsed.number === "number" ? parsed.number
        : typeof parsed.index === "number" ? parsed.index : null;
      const url = typeof parsed.html_url === "string" ? parsed.html_url
        : typeof parsed.url === "string" ? parsed.url : null;
      if (num && Number.isInteger(num) && num > 0) return { number: num, url };
    } catch {
      return null;
    }
  }
  const hashMatch = /#(\d+)\b/.exec(output);
  if (hashMatch) {
    return { number: Number(hashMatch[1]), url: null };
  }
  return null;
}

function issueOrigin(target: ParsedGitRemote) {
  return (target.protocol ?? "https:") + "//" + target.host;
}

export function requestedIssueUrl(target: ParsedGitRemote, number: number) {
  if (!Number.isSafeInteger(number) || number <= 0 || target.slug !== target.owner + "/" + target.repo ||
      !/^[\w-]+\/[\w-][\w.-]*$/.test(target.slug) || target.slug.includes("..")) return;
  const origin = issueOrigin(target);
  try {
    if (new URL(origin).origin !== origin || (target.platform === "github") !== (origin === "https://github.com")) return;
    return origin + "/" + target.slug + "/issues/" + number;
  } catch {
    return;
  }
}

async function detectVisibility(
  cwd: string,
  remote: ParsedGitRemote,
  runCommand: IssueCommandRunner,
): Promise<FactoryRepoVisibility> {
  try {
    if (remote.platform === "github") {
      const { stdout } = await runCommand(
        "gh", ["repo", "view", remote.slug, "--json", "isPrivate,visibility"], cwd,
      );
      const parsed = JSON.parse(stdout) as Record<string, unknown>;
      if (parsed.isPrivate === true) return "private";
      if (parsed.isPrivate === false) return "public";
      if (typeof parsed.visibility === "string") {
        const lower = parsed.visibility.toLowerCase();
        if (lower === "private" || lower === "internal") return "private";
        if (lower === "public") return "public";
      }
      return "unknown";
    }
    const { stdout } = await runCommand("gt", ["api", "repos/" + remote.slug, "--host", issueOrigin(remote), "--no-input"], cwd);
    const parsed = JSON.parse(stdout) as Record<string, unknown>;
    if (parsed.private === true) return "private";
    if (parsed.private === false) return "public";
    return "unknown";
  } catch {
    return "unknown";
  }
}

export async function detectIssueTarget(
  cwd: string,
  mode: FactoryIssueTrackerMode,
  runCommand: IssueCommandRunner = defaultRunner,
): Promise<DetectedIssueTarget | null> {
  if (mode === "none") return null;
  let remoteUrl = "";
  try {
    const result = await runCommand("git", ["remote", "get-url", "origin"], cwd);
    remoteUrl = result.stdout.trim();
  } catch {
    return null;
  }
  const parsed = parseGitRemote(remoteUrl);
  if (!parsed) return null;
  if (mode !== "auto" && parsed.platform !== mode) return null;
  const visibility = await detectVisibility(cwd, parsed, runCommand);
  return { ...parsed, visibility };
}

export async function resolveExistingIssue(
  cwd: string,
  target: DetectedIssueTarget,
  issueNumber: number,
  runCommand: IssueCommandRunner = defaultRunner,
): Promise<CreatedIssue> {
  const result = { platform: target.platform, number: issueNumber, visibility: target.visibility, url: null };
  const expected = requestedIssueUrl(target, issueNumber);
  if (!expected) return result;
  try {
    const github = target.platform === "github";
    const { stdout } = github
      ? await runCommand("gh", ["issue", "view", String(issueNumber), "--repo", "github.com/" + target.slug,
        "--json", "number,url"], cwd)
      : await runCommand("gt", ["api", "repos/" + target.slug + "/issues/" + issueNumber,
        "--host", issueOrigin(target), "--no-input"], cwd);
    const issue = JSON.parse(stdout);
    if (issue.number === issueNumber && (github ? issue.url : issue.html_url) === expected) {
      return { ...result, url: expected };
    }
  } catch {
    return result;
  }
  return result;
}

export async function createRemoteIssue(
  cwd: string,
  target: DetectedIssueTarget,
  title: string,
  body: string,
  runCommand: IssueCommandRunner = defaultRunner,
): Promise<CreatedIssue> {
  if (!title.trim() || !body.trim() || title !== sanitizePublicIssueText(title) || body !== sanitizePublicIssueText(body)) {
    throw new Error("建单内容需重新脱敏并确认");
  }
  const command = target.platform === "github" ? "gh" : "gt";
  const args = target.platform === "github"
    ? ["issue", "create", "--title", title, "--body", body]
    : ["issue", "create", "--title", title, "--body", body];
  const { stdout, stderr } = await runCommand(command, args, cwd);
  const parsed = parseIssueUrlAndNumber(`${stdout}\n${stderr}`);
  if (!parsed) {
    throw new Error(`无法从 ${command} issue create 输出解析 Issue 编号`);
  }
  return {
    platform: target.platform,
    number: parsed.number,
    url: parsed.url,
    visibility: target.visibility,
  };
}
