import { localOperation, type Operation } from "../auto-review/policy";
import {
  FACTORY_LOCAL_CHECKS, mergeConfirmation, type MergeTarget,
  FACTORY_ROLE_LABELS,
  FACTORY_STAGE_META,
  type FactoryRole, type TestAssessment, type TestMode,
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
  testPolicy?: { projectId: string; promptHash?: string; revision: () => number; read: () => Promise<TestMode> };
  reportReview?: (requestId: string, decision: "allow" | "deny" | "manual" | "skipped", reason: string, test?: TestAssessment) => void;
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
const BLOCKED_ENV_ASSIGNMENT = /^(?:CDPATH=|GIT_|GH_|LD_|DYLD_|NODE_OPTIONS=|PATH=|HOME=|PYTHONPATH=|RUBYOPT=|PERL|ENV=|BASH_ENV=|SHELLOPTS=|[A-Z0-9_]*PROXY=)/;
const BLOCKED_BINARIES = new Set([
  "sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh", "eval", "exec", "source", ".",
  "sudo", "su", "doas", "tee", "rm", "rmdir", "unlink", "shred", "dd", "mkfs",
  "fdisk", "diskutil", "kill", "pkill", "killall", "systemctl", "launchctl", "service",
  "shutdown", "reboot", "halt", "chmod", "chown", "chgrp", "crontab", "at", "ssh", "scp",
  "sftp", "rsync", "nc", "ncat", "netcat", "telnet", "ftp", "osascript", "pushd", "popd",
]);
const SHELL_KEYWORDS = new Set(["for", "while", "until", "if", "elif", "then", "else", "do", "done", "fi", "in", "!", "{", "}"]);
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

type Invocation = { words: string[]; redirects: string[]; chained: boolean };

function scanInvocations(command: string, executable: boolean): Invocation[] | null {
  const result: Invocation[] = [];
  const documents: { end: string; tabs: boolean; expand: boolean }[] = [];
  let words: string[] = [];
  let redirects: string[] = [];
  let output = false;
  let input = false;
  let word = "";
  let started = false;
  let quote = "";
  let substitution: { words: string[]; redirects: string[]; output: boolean; input: boolean; word: string; quote: string } | undefined;
  let depth = 0;

  function finishWord() {
    if (!started) return;
    if (output) redirects.push(word);
    else if (!input) words.push(word);
    word = "";
    started = output = input = false;
  }

  function flush(chained = false) {
    finishWord();
    if (output) redirects.push("");
    if (words.length || redirects.length) result.push({ words, redirects, chained });
    words = [];
    redirects = [];
    output = input = false;
  }

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1];
    if (quote === "'") {
      if (ch === quote) quote = "";
      else word += ch;
      continue;
    }
    if (ch === "\\" && next) {
      i++;
      if (next !== "\n") {
        started = true;
        word += next;
      }
      continue;
    }
    if (ch === '"') {
      quote = quote ? "" : ch;
      started = true;
      continue;
    }
    if (ch === "\x60" || (!executable && ch === "$" && /[({A-Za-z_0-9@*#?!]/.test(next ?? ""))) return null;
    if (ch === "$" && next === "(") {
      if (substitution) return null;
      substitution = { words, redirects, output, input, word, quote };
      words = [];
      redirects = [];
      output = input = started = false;
      quote = word = "";
      depth = 0;
      i++;
      continue;
    }
    if (quote) {
      word += ch;
      continue;
    }
    if (ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (executable && ch === "#" && !started) {
      const end = command.indexOf("\n", i);
      i = end < 0 ? command.length : end - 1;
      continue;
    }
    if (ch === "\n") {
      if (!executable) return null;
      flush();
      for (const doc of documents) {
        while (i < command.length) {
          const end = command.indexOf("\n", i + 1);
          const line = command.slice(i + 1, end < 0 ? command.length : end);
          i = end < 0 ? command.length : end;
          if ((doc.tabs ? line.replace(/^\t+/, "") : line) === doc.end) break;
          if (doc.expand && /\$\(|\x60/.test(line)) return null;
        }
      }
      documents.length = 0;
      continue;
    }
    if (/\s/.test(ch)) {
      finishWord();
      continue;
    }
    if (ch === "<" && next === "<" && command[i + 2] !== "<") {
      if (!executable) return null;
      const doc = /^<<(-?)[ \t]*(['"]?)([\w.-]+)\2/.exec(command.slice(i));
      if (doc) {
        finishWord();
        documents.push({ end: doc[3], tabs: !!doc[1], expand: !doc[2] });
        i += doc[0].length - 1;
        continue;
      }
    }
    if (ch === "(" || ch === ")") {
      if (!executable) return null;
      flush();
      if (substitution && ch === ")" && !depth) {
        ({ words, redirects, output, input, word, quote } = substitution);
        substitution = undefined;
        word += "$()";
        started = true;
      } else if (substitution) depth += ch === "(" ? 1 : -1;
      continue;
    }
    if ((ch === "<" || ch === ">") && next === "(") {
      if (!executable) return null;
      finishWord();
      continue;
    }
    if (ch === ">" || ch === "<" || (ch === "&" && next === ">")) {
      if (started && /^\d+$/.test(word)) {
        word = "";
        started = false;
      }
      finishWord();
      if (ch === "&") i++;
      if (ch === "<") input = true;
      else {
        output = true;
        if (command[i + 1] === ">") i++;
        if (command[i + 1] === "&") {
          word = "&";
          started = true;
          i++;
        }
      }
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&") {
      if (ch === "&" && next !== "&") return null;
      flush(ch === "&" && next === "&");
      if (ch === next || (ch === "|" && next === "&")) i++;
      continue;
    }
    started = true;
    word += ch;
  }
  flush();
  if (!executable && (quote || result.length > 12)) return null;
  return result;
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

function isResolveReviewThreadApi(args: string[]): boolean {
  if (args[0] !== "graphql") return false;
  let query = "";
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-f" || arg === "-F" || arg === "--field" || arg === "--raw-field") {
      const value = args[++i] ?? "";
      if (value.startsWith("query=")) query = value.slice("query=".length);
      else if (!/^(?:threadId|id)=[A-Za-z0-9_=-]+$/.test(value)) return false;
      continue;
    }
    if (arg.startsWith("--field=") || arg.startsWith("--raw-field=")) {
      const value = arg.slice(arg.indexOf("=") + 1);
      if (value.startsWith("query=")) query = value.slice("query=".length);
      else if (!/^(?:threadId|id)=[A-Za-z0-9_=-]+$/.test(value)) return false;
      continue;
    }
    if (arg === "-q" || arg === "--jq") {
      i++;
      continue;
    }
    if (arg.startsWith("--jq=")) continue;
    return false;
  }
  const normalized = query.replace(/\s+/g, " ").trim();
  return /^mutation(?:\s*\([^)]*\))?\s*\{\s*resolveReviewThread\s*\(\s*input\s*:\s*\{\s*threadId\s*:\s*(?:"[A-Za-z0-9_=-]+"|\$\w+)\s*\}\s*\)\s*\{\s*thread\s*\{[A-Za-z0-9_\s]*\}\s*\}\s*\}$/.test(normalized);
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
    if (/^(?:-[fF]|--(?:field|raw-field|input)(?:=|$))/.test(arg)) return true;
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

function safeRedirect(path: string, stage: FactoryStageId) {
  if (/^(?:&[12]|\/dev\/null)$/.test(path)) return true;
  if (!TEST_STAGES.has(stage) || !path || path.split("/").includes("..")) return false;
  if (/^(?:\/(?:private\/)?tmp|\$TMPDIR|\$\{TMPDIR\})\/[\w./-]+$/.test(path)) return true;
  return WRITE_STAGES.has(stage) && !/^(?:[~/$]|\.git(?:\/|$))/.test(path);
}

function commandProofs(stage: FactoryStageId, op: Extract<Operation, { kind: "command" }>): Operation[] | null {
  const executable = TEST_STAGES.has(stage);
  const invocations = scanInvocations(op.command, executable);
  if (!invocations?.length) return null;
  const proofs = new Map<string, Operation>();
  let directory: string | undefined = "";
  for (const { words, redirects, chained } of invocations) {
    const prefix = directory;
    if (!chained && directory) directory = undefined;
    if (!redirects.every(path => safeRedirect(path, stage))) return null;
    const syntax = /^(?:bash|sh|zsh) -n (?:\.\/)?([\w][\w.-]*(?:\/[\w][\w.-]*)*)$/.exec(words.join(" "));
    if (syntax && words.length === 3 && words[1] === "-n") {
      if (prefix === undefined || redirects.length || /credential|password|private|keychain|auth\.json/i.test(syntax[1])) return null;
      proofs.set(prefix + syntax[0], { kind: "inspect", command: syntax[0], path: prefix + syntax[1], outsideSandbox: op.outsideSandbox });
      continue;
    }
    let tokens = words;
    while (tokens.length) {
      const [first, ...args] = tokens;
      const bin = first.split("/").pop()!;
      if (/^[A-Za-z_]\w*=/.test(first)) {
        if (BLOCKED_ENV_ASSIGNMENT.test(first)) return null;
        tokens = args;
      } else if (executable && SHELL_KEYWORDS.has(first)) {
        tokens = args;
      } else if (executable && bin === "xargs") {
        tokens = xargsTarget(args);
      } else if (executable && ["command", "env", "time", "builtin", "nohup"].includes(bin)) {
        while (args[0]?.startsWith("-")) {
          const flag = args.shift()!;
          if (flag === "--") break;
          if (bin === "env" && /^(-[SC]|--(?:split-string|chdir))/.test(flag)) return null;
          if (bin === "env" && (flag === "-u" || flag === "--unset")) args.shift();
        }
        tokens = args;
      } else break;
    }
    if (!tokens.length) {
      if (!executable) return null;
      continue;
    }
    const [program, ...args] = tokens;
    const bin = program.split("/").pop()!;
    if (!stageCommandAllowed(stage, bin, args)) return null;
    if (bin === "cd") {
      directory = prefix !== undefined && chained && words[0] === "cd" &&
        /^(?:\.\/)?[\w][\w.-]*(?:\/[\w][\w.-]*)*\/?$/.test(args[0]) &&
        !/[()|;\n]/.test(op.command) ? prefix + args[0].replace(/^\.\//, "").replace(/\/$/, "") + "/" : undefined;
      continue;
    }
    const command = tokens.join(" ");
    if (PACKAGE_MANAGERS.has(bin)) {
      const positional = args.filter(arg => !arg.startsWith("-"));
      const name = ["run", "run-script"].includes(positional[0]) ? positional[1] : positional[0];
      if (name && /^(?:test|typecheck|check|lint|build)$/.test(name)) {
        if (prefix === undefined || args.some(arg => /^(?:--(?:prefix|workspace|cwd|dir|script-shell)|-[wC])/.test(arg))) return null;
        const script = bin + " run " + name;
        proofs.set(prefix + script, { kind: "test", command: script, path: prefix + "package.json", outsideSandbox: op.outsideSandbox });
        continue;
      }
    }
    const candidate = localOperation(command, op.outsideSandbox);
    if (candidate?.path) {
      if (prefix === undefined) return null;
      proofs.set(prefix + command, { ...candidate, path: prefix + candidate.path });
    } else if (candidate && command.startsWith("git ")) proofs.set("git", candidate);
  }
  return [...proofs.values()];
}

function stageCommandAllowed(stage: FactoryStageId, bin: string, args: string[]): boolean {
  const canWrite = WRITE_STAGES.has(stage);
  const canTest = TEST_STAGES.has(stage);
  if (BLOCKED_BINARIES.has(bin)) return false;
  if (bin === "cd") return canTest && safeCdTarget(args);
  if (!canWrite && WRITE_BINARIES.has(bin)) return false;
  if (bin !== "git" && !READ_ONLY_BINARIES.has(bin) &&
      args.some(arg => /^(?:.*\/)?(?:bash|sh|zsh)(?:\s|$)/.test(arg))) return false;
  if (bin === "git") {
    const parsed = parseGitCommand(args);
    if (!parsed) return false;
    const { subcommand, rest } = parsed;
    if (BLOCKED_GIT_SUBCOMMANDS.has(subcommand)) return false;
    if (rest.some(arg => /^--ou(?:t(?:p(?:u(?:t)?)?)?)?(?:=|$)/.test(arg))) return false;
    if (["diff", "log", "show", "format-patch"].includes(subcommand) && rest.some(arg => arg === "-o" || arg.startsWith("-o"))) {
      return false;
    }
    if (subcommand === "apply") {
      const reports = ["--check", "--stat", "--numstat", "--summary"];
      return rest.some(arg => reports.includes(arg)) &&
        rest.every(arg => !arg.startsWith("-") || reports.includes(arg) || arg === "--reverse" || arg === "-R");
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
    if (["branch", "tag"].includes(subcommand) && rest.some(arg => !arg.startsWith("-")) &&
        !rest.some(arg => ["--list", "-l", "--contains", "--merged", "--no-merged", "--points-at"].includes(arg))) return false;
    if (subcommand === "symbolic-ref" && (rest.includes("--delete") || rest.includes("-d") || rest.filter(arg => !arg.startsWith("-")).length > 1)) return false;
    if (subcommand === "stash" && rest[0] !== "list" && rest[0] !== "show") return false;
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
    if (sub === "api") {
      const rest = args.slice(1);
      if (!ghApiMutates(rest)) return true;
      return (stage === "review" || stage === "closing") && isResolveReviewThreadApi(rest);
    }
    return false;
  }
  if (PACKAGE_MANAGERS.has(bin)) {
    if (args.length === 1 && args[0] === "--version") return true;
    if (args.some(arg => /^(?:publish|deploy|unpublish)$/.test(arg))) return false;
    const action = args.find(arg => !arg.startsWith("-"));
    if (!action || action === "login" || action === "logout" ||
        action === "config" || action === "set" || action === "link" || action === "pack" || action === "dlx") return false;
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
  if (bin === "node") {
    const test = args.some(arg => /^--test(?:=|$)/.test(arg));
    if (args.some(arg => /^-r|^--(?:require|import)(?:=|$)/.test(arg))) return false;
    if ((!canTest || test) && args.some(arg => /^-[ep]|^--(?:eval|print)(?:=|$)/.test(arg))) return false;
  }
  if (bin === "find" && args.some(arg => /^-(?:exec|execdir|ok|okdir|delete|fprint|fprintf|fls)$/.test(arg))) return false;
  if (bin === "sed" && !canWrite && hasSedInPlace(args)) return false;
  if ((bin === "perl" || bin === "ruby") && !canWrite && args.some(arg => arg === "-i" || arg.startsWith("-i"))) return false;
  if (!canTest) {
    if (bin === "go" && args[0] === "env" && args.some(arg => /^-[wu]/.test(arg))) return false;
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
  if (op.toolName === "factory_preview_status") {
    return !op.detailType && TEST_STAGES.has(stage);
  }
  if (op.toolName === "factory_preview_sync" || op.toolName === "factory_preview_verify") {
    return !op.detailType && (stage === "implement" || stage === "rework" || stage === "test");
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

const WRAPPER_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);

function extractSubshells(text: string): string[] {
  const found: string[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\" && i + 1 < text.length) {
      i++;
      continue;
    }
    if (text[i] === "`") {
      const start = i + 1;
      i++;
      while (i < text.length && text[i] !== "`") {
        if (text[i] === "\\" && i + 1 < text.length) i++;
        i++;
      }
      const inner = text.slice(start, i).trim();
      if (inner) found.push(inner);
      continue;
    }
    if (text[i] === "$" && text[i + 1] === "(") {
      const start = i + 2;
      let depth = 1;
      let q = "";
      i += 2;
      while (i < text.length && depth > 0) {
        const c = text[i];
        if (q === "'") {
          if (c === "'") q = "";
        } else if (c === "\\" && i + 1 < text.length) {
          i++;
        } else if (q === '"') {
          if (c === '"') q = "";
        } else if (c === "'" || c === '"') {
          q = c;
        } else if (c === "(") {
          depth++;
        } else if (c === ")") {
          depth--;
          if (depth === 0) break;
        }
        i++;
      }
      const inner = text.slice(start, i).trim();
      if (inner) found.push(inner);
    }
  }
  return found;
}

function extractShellInvocations(command: string): string[][] {
  const result: string[][] = [];
  const documents: { end: string; tabs: boolean; expand: boolean }[] = [];
  type Frame = { words: string[]; skipTarget: boolean; word: string; started: boolean; quote: string; parenDepth: number };
  const stack: Frame[] = [];
  let frame: Frame = { words: [], skipTarget: false, word: "", started: false, quote: "", parenDepth: 0 };

  function finishWord() {
    if (!frame.started) return;
    if (!frame.skipTarget) frame.words.push(frame.word);
    frame.word = "";
    frame.started = false;
    frame.skipTarget = false;
  }

  function flush() {
    finishWord();
    if (frame.words.length) result.push(frame.words);
    frame.words = [];
    frame.skipTarget = false;
  }

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1];
    if (frame.quote === "'") {
      if (ch === "'") frame.quote = "";
      else frame.word += ch;
      continue;
    }
    if (ch === "\\" && next) {
      i++;
      if (next !== "\n") {
        frame.started = true;
        frame.word += next;
      }
      continue;
    }
    if (ch === '"') {
      frame.quote = frame.quote ? "" : ch;
      frame.started = true;
      continue;
    }
    if (ch === "`") {
      const start = i + 1;
      i++;
      while (i < command.length && command[i] !== "`") {
        if (command[i] === "\\" && i + 1 < command.length) i++;
        i++;
      }
      const inner = command.slice(start, i).trim();
      if (inner) result.push(...extractShellInvocations(inner));
      frame.started = true;
      frame.word += "$()";
      continue;
    }
    if (ch === "$" && next === "(") {
      stack.push(frame);
      frame = { words: [], skipTarget: false, word: "", started: false, quote: "", parenDepth: 0 };
      i++;
      continue;
    }
    if (frame.quote) {
      frame.word += ch;
      continue;
    }
    if (ch === "'") {
      frame.quote = ch;
      frame.started = true;
      continue;
    }
    if (ch === "#" && !frame.started) {
      const end = command.indexOf("\n", i);
      i = end < 0 ? command.length : end - 1;
      continue;
    }
    if (ch === "\n") {
      flush();
      for (const doc of documents) {
        while (i < command.length) {
          const end = command.indexOf("\n", i + 1);
          const line = command.slice(i + 1, end < 0 ? command.length : end);
          i = end < 0 ? command.length : end;
          if ((doc.tabs ? line.replace(/^\t+/, "") : line) === doc.end) break;
          if (doc.expand) {
            for (const sub of extractSubshells(line)) result.push(...extractShellInvocations(sub));
          }
        }
      }
      documents.length = 0;
      continue;
    }
    if (/\s/.test(ch)) {
      finishWord();
      continue;
    }
    if (ch === "<" && next === "<" && command[i + 2] !== "<") {
      const doc = /^<<(-?)[ \t]*(['"]?)([\w.-]+)\2/.exec(command.slice(i));
      if (doc) {
        finishWord();
        documents.push({ end: doc[3], tabs: !!doc[1], expand: !doc[2] });
        i += doc[0].length - 1;
        continue;
      }
    }
    if ((ch === "<" || ch === ">") && next === "(") {
      finishWord();
      stack.push(frame);
      frame = { words: [], skipTarget: false, word: "", started: false, quote: "", parenDepth: 0 };
      i++;
      continue;
    }
    if (ch === "(") {
      flush();
      if (stack.length) frame.parenDepth++;
      continue;
    }
    if (ch === ")") {
      flush();
      if (stack.length) {
        if (frame.parenDepth > 0) {
          frame.parenDepth--;
        } else {
          frame = stack.pop()!;
          frame.started = true;
          frame.word += "$()";
        }
      }
      continue;
    }
    if (ch === ">" || ch === "<" || (ch === "&" && next === ">")) {
      if (frame.started && /^\d+$/.test(frame.word)) {
        frame.word = "";
        frame.started = false;
      }
      finishWord();
      if (ch === "&") i++;
      if (command[i + 1] === ">" || command[i + 1] === "<") i++;
      if (command[i + 1] === "<") i++;
      if (command[i + 1] === "&") {
        i++;
        while (i + 1 < command.length && /[\d-]/.test(command[i + 1])) i++;
      } else {
        frame.skipTarget = true;
      }
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&") {
      flush();
      if ((ch === "&" && next === "&") || (ch === "|" && (next === "|" || next === "&")) || (ch === ";" && next === ";")) i++;
      continue;
    }
    frame.started = true;
    frame.word += ch;
  }
  while (stack.length) {
    flush();
    frame = stack.pop()!;
  }
  flush();
  return result;
}

function extractGitSubcommand(args: string[]): { subcommand: string; rest: string[] } | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") return null;
    if (arg === "-C" || arg === "-c" || arg === "--git-dir" || arg === "--work-tree" || arg === "--namespace" || arg === "--config-env") {
      i++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return { subcommand: arg, rest: args.slice(i + 1) };
  }
  return null;
}

function isExternalGateCommand(bin: string, args: string[]): boolean {
  if (bin === "git") {
    const parsed = extractGitSubcommand(args);
    if (!parsed) return false;
    const { subcommand, rest } = parsed;
    if (subcommand === "push" || subcommand === "commit") return true;
    if (subcommand === "worktree" && rest[0] !== "list") return true;
    if (subcommand === "branch" && rest.some(arg =>
      /^-[a-zA-Z]*[dDmMf]/.test(arg) || /^--(?:delete|move|copy|force|set-upstream|unset-upstream|edit-description)(?:=|$)/.test(arg),
    )) return true;
    if (subcommand === "tag" && rest.some(arg => /^-[a-zA-Z]*[df]/.test(arg) || /^--(?:delete|force)(?:=|$)/.test(arg))) {
      return true;
    }
    if (subcommand === "remote" && rest.some(arg => ["set-url", "add", "remove", "rm", "rename", "prune", "set-head"].includes(arg))) {
      return true;
    }
    if (subcommand === "symbolic-ref" && (rest.includes("--delete") || rest.includes("-d") || rest.filter(arg => !arg.startsWith("-")).length > 1)) {
      return true;
    }
    return false;
  }
  if (bin === "gh") {
    const sub = args[0];
    if (sub === "pr") return !READ_ONLY_GH_PR_SUBCOMMANDS.has(args[1] ?? "");
    if (sub === "release") return !["view", "list"].includes(args[1] ?? "");
    if (sub === "issue") return !["view", "list", "status"].includes(args[1] ?? "");
    if (sub === "api") return ghApiMutates(args.slice(1));
    if (sub === "repo") return ["delete", "archive", "rename", "create", "edit", "fork"].includes(args[1] ?? "");
    return false;
  }
  if (PACKAGE_MANAGERS.has(bin)) {
    const positional = args.filter(arg => !arg.startsWith("-"));
    const first = positional[0];
    if (!first) return false;
    if (["publish", "unpublish", "deploy", "login", "logout"].includes(first)) return true;
    if ((first === "run" || first === "run-script") && (positional[1] === "deploy" || positional[1] === "publish")) return true;
    return false;
  }
  if (bin === "cargo" && args[0] === "publish") return true;
  if (bin === "twine" && args[0] === "upload") return true;
  if (bin === "poetry" && args[0] === "publish") return true;
  if (bin === "gem" && args[0] === "push") return true;
  if (bin === "docker" && args[0] === "push") return true;
  return false;
}

function hasExternalGate(command: string, depth = 0): boolean {
  if (depth > 4) return true;
  for (const words of extractShellInvocations(command)) {
    let tokens = words;
    while (tokens.length) {
      const [first, ...args] = tokens;
      const bin = first.split("/").pop()!;
      if (/^[A-Za-z_]\w*=/.test(first) || SHELL_KEYWORDS.has(first)) {
        tokens = args;
      } else if (bin === "xargs") {
        tokens = xargsTarget(args);
      } else if (["command", "env", "time", "builtin", "nohup", "exec"].includes(bin)) {
        while (args[0]?.startsWith("-")) {
          const flag = args.shift()!;
          if (flag === "--") break;
          if (bin === "env" && (flag === "-S" || flag === "--split-string")) {
            const splitArg = args.shift();
            if (splitArg && hasExternalGate(splitArg, depth + 1)) return true;
          } else if (bin === "env" && flag.startsWith("--split-string=")) {
            if (hasExternalGate(flag.slice("--split-string=".length), depth + 1)) return true;
          } else if (bin === "env" && (flag === "-u" || flag === "--unset" || flag === "-C" || flag === "--chdir")) {
            args.shift();
          } else if (bin === "exec" && flag === "-a") {
            args.shift();
          }
        }
        tokens = args;
      } else break;
    }
    if (!tokens.length) continue;
    const [program, ...args] = tokens;
    const bin = program.split("/").pop()!;
    if (WRAPPER_SHELLS.has(bin)) {
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === "--") break;
        if (!arg.startsWith("-")) break;
        if (/^-[a-zA-Z]*c$/.test(arg) || arg === "--command") {
          const inner = args[i + 1];
          if (inner && hasExternalGate(inner, depth + 1)) return true;
          break;
        }
      }
      continue;
    }
    if (bin === "eval" && args.length) {
      if (hasExternalGate(args.join(" "), depth + 1)) return true;
      continue;
    }
    if (bin === "trap") {
      const rest = args.filter(arg => !arg.startsWith("-"));
      if (rest.length >= 2 && hasExternalGate(rest[0], depth + 1)) return true;
      continue;
    }
    if (isExternalGateCommand(bin, args)) return true;
  }
  return false;
}

export function factoryOperations(checks: LocalChecks, op: Operation): Operation[] | null {
  const stage = checks.stageId;
  if (!stage || !Object.hasOwn(STAGE_POLICIES, stage)) return null;
  if (stage === "closing" && checks.approvedMerge && matchesMerge(op, checks.approvedMerge)) return [op];
  switch (op.kind) {
    case "inspect": case "models": case "tabs": case "providers":
      return [op];
    case "test":
      if (!TEST_STAGES.has(stage)) return null;
      return [{ kind: "command", command: op.command, outsideSandbox: op.outsideSandbox }];
    case "pr": case "push":
      return stage === "review" ? [op] : null;
    case "tool":
      return stageTool(stage, op) ? [op] : null;
    case "command": {
      if (op.cwd) return null;
      if (TEST_STAGES.has(stage)) {
        return hasExternalGate(op.command) ? null : [op];
      }
      return commandProofs(stage, op);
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
    ...(TEST_STAGES.has(stageId) ? ["审核完整脚本，包括内联代码、变量展开、子命令、管道、重定向和脚本实际作用。允许在 /tmp 等临时目录创建、赋予可执行权限、测试及清理本次创建的临时产物，允许在子 shell 中测试仓库脚本；仅拦截修改或删除工作区外持久文件、破坏性系统变更、凭据读取或明显越权操作。"] : []),
    ...(stageId === "closing" ? [mergeConfirmation(checks.approvedMerge)] : []),
    ...(cleanupLine ? [cleanupLine] : []),
    `用户原始需求：${requirement}`,
  ].join("\n");
}
