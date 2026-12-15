import { operationFor, type Operation } from "../auto-review/policy";
import {
  FACTORY_LOCAL_CHECKS, mergeConfirmation, type MergeTarget,
  FACTORY_ROLE_LABELS,
  FACTORY_STAGE_META,
  type FactoryRole,
  type FactoryStageId,
} from "../../shared/factory";

export type { MergeTarget };

export type LocalChecks = {
  approvedMerge?: MergeTarget;
  workspaceId: string;
  runId?: string;
  cwd: string;
  messageId: string;
  prompt: string;
  requirement: string;
  stageId?: FactoryStageId;
  role?: FactoryRole;
  cleanupWorktreeOnClose?: boolean;
  current: () => boolean;
};

export type FactoryWorkerResolver = (agentId: string, runId?: string) => Promise<LocalChecks | undefined>;

const workers = new Map<string, LocalChecks>();
const pendingReviews = new Map<string, Promise<void>>();
let workerResolver: FactoryWorkerResolver | null = null;

export function trackPendingReview(agentId: string, requestId: string, done: Promise<void>) {
  const key = agentId + "\0" + requestId;
  if (pendingReviews.has(key)) return;
  const settled = done.then(() => {}, () => {});
  pendingReviews.set(key, settled);
  void settled.finally(() => {
    if (pendingReviews.get(key) === settled) pendingReviews.delete(key);
  });
}

export function pendingReviewFor(agentId: string, requestId: string) {
  return pendingReviews.get(agentId + "\0" + requestId);
}

export function registerLocalChecks(agentId: string, checks: LocalChecks) {
  workers.set(agentId, checks);
  return () => {
    if (workers.get(agentId) === checks) workers.delete(agentId);
  };
}

export function localChecksFor(agentId: string) {
  const checks = workers.get(agentId);
  return checks?.current() ? checks : undefined;
}

export function registerFactoryWorkerResolver(resolver: FactoryWorkerResolver) {
  workerResolver = resolver;
  return () => {
    if (workerResolver === resolver) workerResolver = null;
  };
}

export async function resolveFactoryWorker(agentId: string, runId?: string): Promise<LocalChecks | undefined> {
  const live = localChecksFor(agentId);
  if (live) return live;
  if (!workerResolver) return undefined;
  return workerResolver(agentId, runId);
}

export function isLocalCheck(command: string) {
  return FACTORY_LOCAL_CHECKS.some(check => check === command);
}

const TEST_STAGES = new Set<FactoryStageId>(["implement", "rework", "test", "deliver"]);
const WRITE_STAGES = new Set<FactoryStageId>(["implement", "rework"]);
const BLOCKED_ENV_ASSIGNMENT = /^(?:GIT_|GH_|LD_|DYLD_|NODE_OPTIONS=|PATH=|HOME=|PYTHONPATH=|RUBYOPT=|PERL|ENV=|BASH_ENV=|SHELLOPTS=|[A-Z0-9_]*PROXY=)/;
const BLOCKED_BINARIES = new Set([
  "sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh", "eval", "exec", "source", ".",
  "sudo", "su", "doas", "tee", "rm", "rmdir", "unlink", "shred", "dd", "mkfs",
  "fdisk", "diskutil", "kill", "pkill", "killall", "systemctl", "launchctl", "service",
  "shutdown", "reboot", "halt", "chmod", "chown", "chgrp", "crontab", "at", "ssh", "scp",
  "sftp", "rsync", "nc", "ncat", "netcat", "telnet", "ftp", "osascript", "pushd", "popd",
]);
const SHELL_KEYWORDS = new Set(["for", "while", "until", "if", "elif", "then", "else", "do", "done", "fi", "in", "!"]);
const WRITE_BINARIES = new Set([
  "mv", "cp", "touch", "mkdir", "ln", "install", "truncate", "patch",
]);
const READ_ONLY_BINARIES = new Set([
  "pwd", "ls", "tree", "cat", "head", "tail", "wc", "stat", "file", "which", "dirname",
  "basename", "realpath", "readlink", "date", "uname", "id", "whoami", "true", "false",
  "echo", "printf", "test", "[", "sort", "uniq", "cut", "tr", "diff", "cmp", "comm",
  "grep", "egrep", "fgrep", "rg", "fd", "find", "sed", "jq", "du", "df", "mktemp", "awk",
]);
const VERSION_BINARIES = new Set([
  "node", "npm", "pnpm", "yarn", "bun", "git", "tsc", "python3", "python", "swift", "cargo", "go", "rustc",
]);
const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "status", "diff", "log", "show", "ls-files", "ls-tree", "rev-parse", "rev-list", "branch",
  "tag", "describe", "shortlog", "blame", "grep", "cat-file", "merge-base", "for-each-ref",
  "symbolic-ref", "remote", "worktree", "stash", "check-ignore", "version",
]);
const BLOCKED_GIT_SUBCOMMANDS = new Set([
  "push", "reset", "clean", "config", "filter-branch", "filter-repo", "gc", "rebase", "merge", "cherry-pick",
]);
const READ_ONLY_GH_PR_SUBCOMMANDS = new Set(["view", "list", "diff", "checks", "status"]);
const REVIEW_GH_PR_SUBCOMMANDS = new Set(["edit", "review", "comment"]);
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);

function extractSubshell(command: string, start: number, allowVars: boolean): { inner: string; end: number } | null {
  let quote: "'" | '"' | null = null;
  let escape = false;
  let depth = 1;
  for (let i = start; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1] ?? "";
    if (ch === "\r") return null;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === "\\") {
      escape = true;
      continue;
    }
    if (ch === "\n" || ch === "`") return null;
    if (quote === '"') {
      if (ch === "$" && !allowVars && /[({A-Za-z_0-9@*#?!]/.test(next)) return null;
      if (ch === "$" && next === "(") return null;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "$" && next === "(") return null;
    if (ch === "(") depth++;
    if (ch === ")") {
      depth--;
      if (depth === 0) {
        const inner = command.slice(start, i).trim();
        return inner ? { inner, end: i } : null;
      }
    }
  }
  return null;
}

function skipHeredocBody(command: string, afterNewline: number, delimiter: string, stripTabs: boolean): number | null {
  let pos = afterNewline;
  while (pos <= command.length) {
    const end = command.indexOf("\n", pos);
    const lineEnd = end < 0 ? command.length : end;
    const rawLine = command.slice(pos, lineEnd);
    const line = stripTabs ? rawLine.replace(/^\t+/, "") : rawLine;
    if (line === delimiter) return end < 0 ? command.length : end;
    if (end < 0) return null;
    pos = end + 1;
  }
  return null;
}

function splitShellSegments(command: string, allowExtended = false): { parts: string[]; subcommands: string[] } | null {
  if (command.includes("\r")) return null;
  const parts: string[] = [];
  const subcommands: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escape = false;
  const heredocs: { delimiter: string; stripTabs: boolean }[] = [];
  const pushCurrent = () => {
    const trimmed = current.trim();
    if (trimmed) parts.push(trimmed);
    current = "";
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1] ?? "";
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\n") {
      if (!allowExtended) return null;
      pushCurrent();
      if (heredocs.length) {
        let pos = i + 1;
        while (heredocs.length) {
          const doc = heredocs.shift()!;
          const nextPos = skipHeredocBody(command, pos, doc.delimiter, doc.stripTabs);
          if (nextPos === null) return null;
          pos = nextPos + 1;
        }
        i = pos - 1;
      }
      continue;
    }
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === "\\") {
      current += ch;
      escape = true;
      continue;
    }
    if (quote === '"') {
      if (ch === "`") return null;
      if (ch === "$" && next === "(") {
        if (!allowExtended) return null;
        const extracted = extractSubshell(command, i + 2, allowExtended);
        if (!extracted || subcommands.length >= 6) return null;
        subcommands.push(extracted.inner);
        current += "__sub__";
        i = extracted.end;
        continue;
      }
      if (ch === "$" && !allowExtended && /[({A-Za-z_0-9@*#?!]/.test(next)) return null;
      current += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "`") return null;
    if (ch === "<" && next === "<" && command[i + 2] !== "<") {
      if (!allowExtended) return null;
      const match = /^<<(-?)[ \t]*(?:'([\w-]+)'|"([\w-]+)"|([\w-]+))/.exec(command.slice(i));
      if (!match) return null;
      heredocs.push({ delimiter: match[2] ?? match[3] ?? match[4], stripTabs: match[1] === "-" });
      i += match[0].length - 1;
      continue;
    }
    if (ch === "$" && next === "(") {
      if (!allowExtended) return null;
      const extracted = extractSubshell(command, i + 2, allowExtended);
      if (!extracted || subcommands.length >= 6) return null;
      subcommands.push(extracted.inner);
      current += "__sub__";
      i = extracted.end;
      continue;
    }
    if (ch === "$" && !allowExtended && /[({A-Za-z_0-9@*#?!]/.test(next)) return null;
    if ((ch === "<" || ch === ">") && next === "(") return null;
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      if (!current.trim()) return null;
      pushCurrent();
      i++;
      continue;
    }
    if (ch === "|" || ch === ";") {
      if (!current.trim()) return null;
      pushCurrent();
      continue;
    }
    if (ch === "&") {
      const prev = i > 0 ? command[i - 1] : "";
      if (prev !== ">" && next !== ">") return null;
    }
    current += ch;
  }
  if (quote !== null || escape || heredocs.length) return null;
  if (current.trim()) parts.push(current.trim());
  const maxParts = allowExtended ? 32 : 12;
  if (!parts.length || parts.length > maxParts) return null;
  return { parts, subcommands };
}

function stripSafeRedirects(segment: string, allowTempRedirect = false): { text: string; hasWriteRedirect: boolean } {
  let text = "";
  let hasWriteRedirect = false;
  let quote: "'" | '"' | null = null;
  let escape = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote === "'") {
      text += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (escape) {
      text += ch;
      escape = false;
      continue;
    }
    if (ch === "\\") {
      text += ch;
      escape = true;
      continue;
    }
    if (quote === '"') {
      text += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      text += ch;
      continue;
    }
    const rest = segment.slice(i);
    const prev = i > 0 ? segment[i - 1] : " ";
    if (/\s/.test(prev) || i === 0) {
      const safeFd = /^(?:[12]?>&[12]|[12&]?>\s*\/dev\/null)(?=$|\s)/.exec(rest);
      if (safeFd) {
        i += safeFd[0].length - 1;
        continue;
      }
      if (allowTempRedirect) {
        const safeTemp = /^(?:[12&]?>{1,2})\s*(?:\/(?:private\/)?tmp\/[\w./-]+|"(?:\/(?:private\/)?tmp|\$TMPDIR|\$\{TMPDIR\})\/[^"\r\n]+"|'(?:\/(?:private\/)?tmp)\/[^'\r\n]+')(?=$|\s)/.exec(rest);
        if (safeTemp && !safeTemp[0].includes("..")) {
          i += safeTemp[0].length - 1;
          continue;
        }
      }
    }
    if (ch === ">") hasWriteRedirect = true;
    text += ch;
  }
  return { text: text.trim().replace(/\s+/g, " "), hasWriteRedirect };
}

function shellTokens(text: string): string[] | null {
  const tokens: string[] = [];
  let current = "";
  let hasToken = false;
  let quote: "'" | '"' | null = null;
  let escape = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      hasToken = true;
      continue;
    }
    if (escape) {
      current += ch;
      escape = false;
      hasToken = true;
      continue;
    }
    if (ch === "\\") {
      escape = true;
      hasToken = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else current += ch;
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (quote !== null || escape) return null;
  if (hasToken) tokens.push(current);
  return tokens;
}

function parseGitCommand(args: string[]): { subcommand: string; rest: string[] } | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--no-pager" || arg === "--no-optional-locks" || arg === "--paginate") continue;
    if (arg === "--version" || arg === "-v") return { subcommand: "version", rest: args.slice(i + 1) };
    if (arg === "-C") {
      const target = args[i + 1];
      if (!target || target.startsWith("/") || target.split("/").includes("..")) return null;
      i++;
      continue;
    }
    if (arg.startsWith("-")) return null;
    return { subcommand: arg, rest: args.slice(i + 1) };
  }
  return null;
}

function ghApiMutates(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.includes("/merge")) return true;
    if (arg === "-X" || arg === "--method") {
      const method = args[i + 1]?.toUpperCase();
      if (method !== "GET" && method !== "HEAD") return true;
      i++;
      continue;
    }
    if (arg.startsWith("--method=")) {
      const method = arg.slice("--method=".length).toUpperCase();
      if (method !== "GET" && method !== "HEAD") return true;
      continue;
    }
    if (arg.startsWith("-X") && arg.length > 2) {
      const method = arg.slice(2).toUpperCase();
      if (method !== "GET" && method !== "HEAD") return true;
      continue;
    }
    if (/^(?:-f|-F|--field|--raw-field|--input)(?:=|$)/.test(arg)) return true;
  }
  return false;
}

function hasSedInPlace(args: string[]): boolean {
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "--in-place" || arg.startsWith("--in-place=") || /^-[a-zA-Z]*i/.test(arg)) return true;
  }
  return false;
}

function isDeliverBuild(bin: string, args: string[]): boolean {
  if (args.at(-1) === "build") return true;
  if (PACKAGE_MANAGERS.has(bin)) return args.includes("build");
  if ((bin === "swift" || bin === "cargo" || bin === "go" || bin === "vite" || bin === "next") && args[0] === "build") return true;
  return bin === "tsc" && args.some(arg => arg === "-b" || arg === "--build");
}

function safeCdTarget(args: string[]): boolean {
  if (args.length !== 1) return false;
  const target = args[0];
  if (!target || target === "-" || target.split("/").includes("..")) return false;
  return !target.startsWith("/") || /^\/(?:private\/)?tmp(?:\/|$)/.test(target);
}

function xargsTarget(args: string[]): string[] {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    const flag = args[i];
    i++;
    if (/^-[IJLnPsEd]$/.test(flag) && i < args.length) i++;
  }
  return i < args.length ? args.slice(i) : ["echo"];
}

function stageCommandAllowed(stage: FactoryStageId, text: string, hasWriteRedirect: boolean): boolean {
  const rawTokens = shellTokens(text);
  if (!rawTokens?.length) return false;
  const canWrite = WRITE_STAGES.has(stage);
  const canTest = TEST_STAGES.has(stage);
  let index = 0;
  if (canTest) {
    if (rawTokens[0] === "for" && rawTokens.length >= 3 && rawTokens[2] === "in") return !hasWriteRedirect || canWrite;
    while (index < rawTokens.length && SHELL_KEYWORDS.has(rawTokens[index])) index++;
    if (index >= rawTokens.length) return !hasWriteRedirect || canWrite;
  }
  while (index < rawTokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rawTokens[index])) {
    if (BLOCKED_ENV_ASSIGNMENT.test(rawTokens[index])) return false;
    index++;
  }
  if (index >= rawTokens.length) return canTest && (!hasWriteRedirect || canWrite);
  const tokens = rawTokens.slice(index);
  const bin = tokens[0].includes("/") ? tokens[0].split("/").pop()! : tokens[0];
  const args = tokens.slice(1);

  if (BLOCKED_BINARIES.has(bin)) return false;
  if (bin === "cd") return canTest && safeCdTarget(args);
  if (bin === "xargs") {
    if (!canTest) return false;
    const wrapped = xargsTarget(args);
    return stageCommandAllowed(stage, wrapped.join(" "), hasWriteRedirect);
  }
  if (bin !== "git" && !READ_ONLY_BINARIES.has(bin) &&
      args.some(arg => /^(?:.*\/)?(?:bash|sh|zsh)(?:\s|$)/.test(arg))) return false;
  if (!canWrite && (hasWriteRedirect || WRITE_BINARIES.has(bin))) return false;
  if (bin === "git") {
    const parsed = parseGitCommand(args);
    if (!parsed) return false;
    const { subcommand, rest } = parsed;
    if (BLOCKED_GIT_SUBCOMMANDS.has(subcommand)) return false;
    if (rest.some(arg => /^--ou(?:t(?:p(?:u(?:t)?)?)?)?(?:=|$)/.test(arg))) return false;
    if (["diff", "log", "show", "format-patch"].includes(subcommand) && rest.some(arg => arg === "-o" || arg.startsWith("-o"))) {
      return false;
    }
    if (subcommand === "worktree" && rest[0] !== "list") return false;
    if (subcommand === "branch" && rest.some(arg =>
      /^-[a-zA-Z]*[dDmMf]/.test(arg) || /^--(?:delete|move|copy|force|set-upstream|unset-upstream|edit-description)(?:=|$)/.test(arg),
    )) return false;
    if (subcommand === "tag" && rest.some(arg => /^-[a-zA-Z]*[df]/.test(arg) || /^--(?:delete|force)(?:=|$)/.test(arg))) {
      return false;
    }
    if (subcommand === "remote" && rest.some(arg => ["set-url", "add", "remove", "rm", "rename", "prune", "set-head"].includes(arg))) {
      return false;
    }
    if (subcommand === "stash" && rest[0] && rest[0] !== "list" && rest[0] !== "show") return false;
    if (subcommand === "add" || subcommand === "commit") return stage === "review";
    if (!READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) return false;
    return true;
  }
  if (bin === "gh") {
    const sub = args[0];
    if (sub === "pr") {
      const action = args[1];
      if (!action) return false;
      if (READ_ONLY_GH_PR_SUBCOMMANDS.has(action)) return true;
      return stage === "review" && REVIEW_GH_PR_SUBCOMMANDS.has(action);
    }
    if (sub === "issue") return ["view", "list", "status"].includes(args[1] ?? "");
    if (sub === "run") return ["view", "list"].includes(args[1] ?? "");
    if (sub === "repo") return args[1] === "view";
    if (sub === "api") return !ghApiMutates(args.slice(1));
    return false;
  }
  if (PACKAGE_MANAGERS.has(bin)) {
    if (args.length === 1 && args[0] === "--version") return true;
    const action = args[0];
    if (!action || action === "publish" || action === "deploy" || action === "login" || action === "logout" ||
        action === "config" || action === "set" || action === "link" || action === "pack" || action === "dlx") return false;
    if (action === "run" && args[1] === "deploy") return false;
    if (["install", "ci", "i", "add", "remove", "rm", "uninstall", "update", "upgrade"].includes(action)) {
      return canWrite && (action === "ci" || action === "install") && args.includes("--ignore-scripts");
    }
    if (!canTest) return false;
    return !(stage === "deliver" && isDeliverBuild(bin, args));
  }
  if (bin === "cargo" && args[0] === "publish") return false;
  if ((bin === "twine" && args[0] === "upload") || (bin === "poetry" && args[0] === "publish") ||
      (bin === "gem" && args[0] === "push") || (bin === "docker" && args[0] === "push")) return false;
  if ((bin === "rg" || bin === "grep" || bin === "egrep" || bin === "fgrep") &&
      args.some(arg => /^--pre(?:-glob)?(?:=|$)/.test(arg))) return false;
  if (bin === "node" && args.some(arg =>
    arg === "-e" || arg === "-p" || arg === "-r" || /^--(?:eval|print|require|import)(?:=|$)/.test(arg),
  )) return false;
  if (bin === "find" && args.some(arg => /^-(?:exec|execdir|ok|okdir|delete|fprint|fprintf|fls)$/.test(arg))) return false;
  if (bin === "sed" && !canWrite && hasSedInPlace(args)) return false;
  if ((bin === "perl" || bin === "ruby") && !canWrite && args.some(arg => arg === "-i" || arg.startsWith("-i"))) return false;
  if (!canTest) {
    if (READ_ONLY_BINARIES.has(bin)) return true;
    if (bin === "go" && ["list", "env", "version"].includes(args[0] ?? "")) return true;
    return VERSION_BINARIES.has(bin) && (args.length === 1 && (args[0] === "--version" || args[0] === "version"));
  }
  if (stage === "deliver" && isDeliverBuild(bin, args)) return false;
  return true;
}

export function matchesMerge(op: Operation, target: MergeTarget) {
  if (target.platform !== "github" || target.origin !== "https://github.com" || target.issue === undefined) return false;
  const { repo, number, sha } = target;
  if (op.kind === "command" && !op.cwd) {
    const match = /^gh pr merge (\S+)(?: --repo ([\w./-]+))?(?: --(?:squash|merge|rebase))? --match-head-commit ([0-9a-f]{40})$/.exec(op.command);
    if (!match || match[3] !== sha) return false;
    if (match[2]) return match[1] === String(number) && (match[2] === "github.com/" + repo ||
      (match[2] === repo && (!process.env.GH_HOST || process.env.GH_HOST === "github.com")));
    return match[1] === "https://github.com/" + repo + "/pull/" + number;
  }
  if (op.kind !== "tool" || op.detailType || op.mcp?.server !== "github" || op.mcp.tool !== "merge_pull_request") return false;
  const args = op.args;
  const [owner, name] = repo.split("/");
  return args.owner === owner && args.repo === name && args.sha === sha &&
    ("pullNumber" in args) !== ("pull_number" in args) && (args.pullNumber ?? args.pull_number) === number &&
    (args.merge_method === undefined || ["merge", "squash", "rebase"].some(value => value === args.merge_method)) &&
    Object.keys(args).every(key => ["owner", "repo", "pullNumber", "pull_number", "merge_method", "sha"].includes(key));
}

function stageTool(stage: FactoryStageId, op: Extract<Operation, { kind: "tool" }>) {
  if (op.mcp) {
    if (op.mcp.server !== "github" || op.detailType) return false;
    if (/^(?:get_file_contents|get_pull_request|pull_request_read|list_pull_requests|list_commits|issue_read)$/.test(op.mcp.tool)) return true;
    if (stage === "review") return /^(?:create_pull_request|update_pull_request|create_pull_request_review)$/.test(op.mcp.tool);
    return false;
  }
  if (/^(?:view_file|read_file|view_file_outline|list_dir|grep_search|find_by_name|search_files)$/.test(op.toolName)) {
    if (/^(?:view_file|read_file|view_file_outline)$/.test(op.toolName) && !op.filePath) return false;
    return !op.detailType || op.detailType === "read" || op.detailType === "search";
  }
  if (stage !== "implement" && stage !== "rework") return false;
  if (op.detailType && op.detailType !== "write" && op.detailType !== "edit") return false;
  if (/^(?:rename_file|move_file)$/.test(op.toolName)) return !!op.oldPath && !!op.newPath;
  return /^(?:write_to_file|write_file|edit_file|replace_file_content|multi_replace_file_content)$/.test(op.toolName) &&
    !!(op.filePath || (op.oldPath && op.newPath));
}

export function factoryOperations(checks: LocalChecks, op: Operation): Operation[] | null {
  const stage = checks.stageId;
  if (!stage || !Object.hasOwn(STAGE_POLICIES, stage)) return null;
  if (stage === "closing" && checks.approvedMerge && matchesMerge(op, checks.approvedMerge)) return [op];
  switch (op.kind) {
    case "inspect": case "models": case "tabs": case "providers":
      return [op];
    case "test":
      return TEST_STAGES.has(stage) && !(stage === "deliver" && op.command.endsWith(" build")) ? [op] : null;
    case "pr": case "push":
      return stage === "review" ? [op] : null;
    case "tool":
      return stageTool(stage, op) ? [op] : null;
    case "command": {
      if (op.cwd) return null;
      const split = splitShellSegments(op.command, TEST_STAGES.has(stage));
      if (!split) return null;
      const operations: Operation[] = [];
      for (const sub of split.subcommands) {
        const verified = factoryOperations(
          { ...checks, stageId: "intake" },
          { kind: "command", command: sub, outsideSandbox: op.outsideSandbox },
        );
        if (!verified) return null;
        operations.push(...verified);
      }
      for (const part of split.parts) {
        const syntax = /^(?:bash|sh|zsh)[ \t]+-n[ \t]+(?:\.\/)?([\w][\w.-]*(?:\/[\w][\w.-]*)*)$/.exec(part);
        if (syntax) {
          if (/credential|password|private|keychain|auth\.json/i.test(syntax[1])) return null;
          operations.push({ kind: "inspect", command: part, path: syntax[1], outsideSandbox: op.outsideSandbox });
          continue;
        }
        const { text, hasWriteRedirect } = stripSafeRedirects(part, TEST_STAGES.has(stage));
        if (!text) return null;
        const segment = operationFor({
          id: "segment", provider: "antigravity", kind: "tool", name: "run_command",
          input: { CommandLine: text, BypassSandbox: op.outsideSandbox },
        }, checks.cwd, true);
        if (!segment || segment.kind === "push" || segment.kind === "pr") return null;
        if (!hasWriteRedirect && (segment.kind === "inspect" || segment.kind === "test")) {
          if (!factoryOperations(checks, segment)) return null;
          operations.push(segment);
          continue;
        }
        if (!stageCommandAllowed(stage, text, hasWriteRedirect)) return null;
        operations.push({ kind: "command", command: part, outsideSandbox: op.outsideSandbox });
      }
      return operations;
    }
  }
}

const STAGE_POLICIES: Partial<Record<FactoryStageId, string>> = {
  intake: "阶段：需求入场（只读分析）。允许读取当前工作区及关联主仓、node_modules、SDK 类型定义、文档、技能与日志以做只读核验；禁止修改源码、推送、建 PR、合并或删除工作树。",
  design: "阶段：设计分析（只读架构分析）。允许读取当前工作区及关联主仓、node_modules、SDK 类型定义、文档、技能与日志以做接口与实现核验；禁止修改源码、推送、建 PR、合并或删除工作树。",
  implement: "阶段：研发实现。允许读取任意相关源码/依赖/主仓 node_modules/SDK 定义/文档与日志，允许在当前工作区编辑文件、安装本地开发依赖、运行构建/类型检查/测试与只读 Git 检查；禁止修改工作区外文件、推送远端、创建 PR、合并或发布。",
  rework: "阶段：返工修复。允许读取任意相关源码/依赖/主仓 node_modules/SDK 定义/文档与日志，允许在当前工作区修复代码、补充测试、运行构建/类型检查/测试与只读 Git 检查；禁止修改工作区外文件、推送远端、创建 PR、合并或发布。",
  test: "阶段：测试验收（独立验证与测试）。允许读取当前工作区及关联主仓/兄弟目录中的源码、node_modules、SDK .d.ts 类型定义、文档与日志（Git worktree 经常需要读取主仓依赖或类型定义），并允许在当前工作区执行只读 Git/文件/依赖检查以及各类项目测试、类型检查、lint、构建和单测脚本（含复合验证命令与指定测试文件）；禁止修改被测源码、推送远端、创建 PR、合并或删除工作树。",
  deliver: "阶段：内部交付准备。允许读取相关源码/依赖/文档与日志，执行只读核验改动与运行测试/检查命令；禁止修改源码、推送远端、创建 PR、合并或删除工作树。",
  review: "阶段：代码评审（用户已明确批准发布门禁）。允许只读核验相关代码与依赖，允许提交、推送当前功能分支、创建或更新 PR 以及提交正式评审；禁止合并 PR 或删除工作树。",
  closing: "阶段：合并与收尾。允许只读核验，仅可合并下列已确认目标并回读确认；严禁在当前会话中删除分支、删除或清理工作树、归档工作区。",
};

export function formatFactoryStagePolicy(checks: LocalChecks): string {
  const stageId = checks.stageId ?? "test";
  const stageTitle = FACTORY_STAGE_META[stageId]?.title ?? stageId;
  const roleLabel = checks.role ? FACTORY_ROLE_LABELS[checks.role] : "岗位";
  const requirement = checks.requirement.trim();
  const policy = STAGE_POLICIES[stageId] ?? STAGE_POLICIES.test!;
  const cleanupLine = stageId === "closing"
    ? checks.cleanupWorktreeOnClose
      ? "cleanupWorktreeOnClose=true，工作树清理与工作区归档由编排器在落盘后执行。"
      : "cleanupWorktreeOnClose=false，保留工作树和分支并核验保留状态。"
    : "";
  return [
    `软件工厂自动执行授权（${stageTitle} · ${roleLabel}）。用户在可信工作区启动了软件工厂流水线，目标是日常研发与测试全自动运行。请按意图和实际风险审核：放行低/中风险且符合本阶段目标的只读、构建、测试与开发操作（含读取同一 Git 仓库下的关联工作树、主仓及声明为本地依赖的兄弟目录里的非敏感源码、SDK 类型定义和文档）；仅拦截高危、破坏性、敏感凭据访问、越权写入或明显偏离本阶段目标的操作。`,
    policy,
    ...(stageId === "closing" ? [mergeConfirmation(checks.approvedMerge)] : []),
    ...(cleanupLine ? [cleanupLine] : []),
    `用户原始需求：${requirement}`,
  ].join("\n");
}
