import { execCommand } from "@getpaseo/plugin/server";
import type {
  FactoryIssuePlatform,
  FactoryIssueTrackerMode,
  FactoryRepoVisibility,
  FactoryRun,
} from "../../shared/factory";

export type IssueCommandRunner = (
  command: string,
  args: string[],
  cwd: string,
) => Promise<{ stdout: string; stderr: string }>;

export type ParsedGitRemote = {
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
  let path = "";
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(trimmed);
  if (scp && !trimmed.includes("://")) {
    host = scp[1];
    path = scp[2];
  } else {
    try {
      const parsed = new URL(trimmed);
      host = parsed.hostname;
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
  return { host, owner, repo, slug: `${owner}/${repo}`, platform };
}

export function formatIssueDraft(run: FactoryRun): { title: string; body: string } {
  const title = run.title.trim() || run.requirement.trim().split("\n")[0].slice(0, 120);
  const sections = [
    "## Requirement",
    "",
    run.requirement.trim(),
  ];
  if (run.acceptanceCriteria.length) {
    sections.push("", "## Acceptance Criteria", "", ...run.acceptanceCriteria.map(item => `- [ ] ${item}`));
  }
  sections.push(
    "",
    "---",
    `Created by Paseo Software Factory (\`${run.templateId}\`, run \`${run.id.slice(0, 8)}\`).`,
  );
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
    const { stdout } = await runCommand("gt", ["api", `repos/${remote.slug}`], cwd);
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
  try {
    if (target.platform === "github") {
      const { stdout } = await runCommand(
        "gh", ["issue", "view", String(issueNumber), "--json", "number,url"], cwd,
      );
      const parsed = parseIssueUrlAndNumber(stdout);
      if (parsed) {
        return { platform: target.platform, number: parsed.number, url: parsed.url, visibility: target.visibility };
      }
    } else {
      const { stdout } = await runCommand("gt", ["api", `repos/${target.slug}/issues/${issueNumber}`], cwd);
      const parsed = parseIssueUrlAndNumber(stdout);
      if (parsed) {
        return { platform: target.platform, number: parsed.number, url: parsed.url, visibility: target.visibility };
      }
    }
  } catch {
    return { platform: target.platform, number: issueNumber, url: null, visibility: target.visibility };
  }
  return { platform: target.platform, number: issueNumber, url: null, visibility: target.visibility };
}

export async function createRemoteIssue(
  cwd: string,
  target: DetectedIssueTarget,
  title: string,
  body: string,
  runCommand: IssueCommandRunner = defaultRunner,
): Promise<CreatedIssue> {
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
