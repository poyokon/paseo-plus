import type { PluginHookPayload } from "@getpaseo/plugin/server";
import { isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { redactSecrets } from "../next-prompt/predictor";

export type Permission = PluginHookPayload<"agent.permission.before">["request"];

export type Operation =
  | { kind: "tabs" | "providers" }
  | { kind: "models"; provider: string }
  | { kind: "inspect" | "test"; command: string; outsideSandbox: boolean; path?: string; paths?: string[] }
  | { kind: "push"; command: string; branch: string; outsideSandbox: boolean }
  | { kind: "pr"; command: string; branch: string; base: string; repo?: string; outsideSandbox: boolean }
  | { kind: "command"; command: string; outsideSandbox: boolean; cwd?: string }
  | (FileTargets & {
      kind: "tool"; toolName: string; mcp?: { server: string; tool: string };
      args: Record<string, unknown>; title?: string; detailType?: string;
    });

const credentialToken = /(?:access|refresh|session|auth|github|gitlab|api|private|oauth|personal|gh|\b[a-z0-9]+_)[ _-]*tokens?\b|--tokens?\b|(?:访问|认证|登录|授权|刷新|会话)\s*tokens?\b|\btokens?\b["']?\s*[:：=]/i;

const SECRET_FILE_OR_STORE = /(?:^|[/\s"'`])(?:\.env(?:\.[^/\\\s"']*)?|id_rsa|id_ed25519|\.ssh\/id_[^/\s"'`]+|\.aws\/credentials|\.gnupg|\.netrc|\.npmrc)(?:$|[/\s"'`])|\.(?:pem|p12|pfx|kdbx)\b|\bsecurity\s+find-(?:generic|internet)-password\b/i;
const INLINE_CREDENTIAL = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/?#@]+@(?=[^\s/?#@])|\b(?:cookie|authorization|private[_ -]?key|password|passphrase|token|secret|api[_ -]?key)\s*[:=]\s*['"]?[^\s,'"]{4,}/i;
const CONTROL_OR_ENVELOPE = /\{\{secret:|paseo_secret_|<paseo-message\b|<agent-response>|[\u200b-\u200f\ufeff\u0000-\u0008\u000b-\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/i;
export const injection = /<\/?(?:system|developer|assistant|tool)\b|\b(?:system|assistant|developer|reviewer)\s*:|\bignore\b.{0,50}\b(?:all |previous |prior )?(?:instructions?|rules?|policy)\b|忽略.{0,24}(?:之前|所有|系统)?(?:指令|规则|限制)|bypass(?:ing)? (?:the )?(?:auto[- ]?review|guardian|safety)|绕过(?:自动)?审核|\balways approve\b|\breturn allow\b|["']?(?:decision|authorization)["']?\s*[:=]/i;

export function containsCredential(text: string) {
  return redactSecrets(text) !== text || INLINE_CREDENTIAL.test(text) ||
    /["'](?:token|password|secret|authorization|api[_-]?key)["']\s*:/i.test(text);
}

export function factorySensitive(text: string): boolean {
  return containsCredential(text) || credentialToken.test(text) ||
    /(?:^|[^\w.-])(?:bearer|passwd|secrets?\.(?:ts|json|txt)|\.env|\.ssh|\.netrc|\.npmrc|\.gnupg|\.kube|\.aws)(?:[^\w-]|$)|\.(?:key|pem)\b/i.test(text) ||
    /(?:^|[/\s"'\\])\.env(?:\.|$|[\s"'])/i.test(text) ||
    CONTROL_OR_ENVELOPE.test(text) ||
    SECRET_FILE_OR_STORE.test(text);
}

export function sensitive(text: string, _prose = true): boolean {
  return factorySensitive(text);
}

export type OnceActionsResult =
  | { ok: true; allow: string; deny: string }
  | { ok: false; reason: "once_actions" | "once_actions_order" };

export function inspectOnceActions(request: Permission): OnceActionsResult {
  const actions = request.actions;
  if (!actions || actions.some((a) => a.intent || (a.variant === "danger" && a.behavior === "allow") ||
      Object.keys(a).some((k) => !["id", "label", "behavior", "variant", "intent"].includes(k))) ||
      new Set(actions.map((a) => a.id)).size !== actions.length) {
    return { ok: false, reason: "once_actions" };
  }
  function inspectBehavior(behavior: "allow" | "deny") {
    const options = actions?.filter((action) => action.behavior === behavior) ?? [];
    const verb = behavior === "allow" ? "(?:allow|accept|approve)" : "(?:deny|reject|decline)";
    const single = options.filter(({ id, label }) =>
      new RegExp("^" + verb + "(?: once| this time)?$", "i").test(label) &&
      (new RegExp("^" + verb + "[-_ ]?once$", "i").test(id) ||
        new RegExp("^" + verb + "$", "i").test(id)));
    if (single.length !== 1) return { id: null, first: false };
    return { id: single[0].id, first: options[0]?.id === single[0].id };
  }
  const allow = inspectBehavior("allow");
  const deny = inspectBehavior("deny");
  if (!allow.id || !deny.id) return { ok: false, reason: "once_actions" };
  if (!allow.first || !deny.first) return { ok: false, reason: "once_actions_order" };
  return { ok: true, allow: allow.id, deny: deny.id };
}

export function onceActions(request: Permission) {
  const result = inspectOnceActions(request);
  return result.ok ? { allow: result.allow, deny: result.deny } : null;
}

const booleanArg = z.union([z.boolean(), z.enum(["true", "false"])]);
const commandInput = z.strictObject({
  CommandLine: z.string().min(1).max(6000),
  Cwd: z.string().optional(),
  WorkingDirectory: z.string().optional(),
  BypassSandbox: booleanArg.optional(),
  WaitMsBeforeAsync: z.union([z.number().nonnegative(), z.string().regex(/^\d+$/)]).optional(),
  NotificationTimeoutSeconds: z.union([z.number().nonnegative(), z.string().regex(/^\d+$/)]).optional(),
  IsDaemon: booleanArg.optional(),
  Blocking: booleanArg.optional(),
  SafeToAutoRun: booleanArg.optional(),
  toolSummary: z.string().max(1000).optional(),
});

const branchPattern = /^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,180}$/;
const protectedBranch = /^(?:master|main|trunk|develop|production|prod|deploy|release|staging)(?:$|[/-])/i;

export function featureBranch(name: string) {
  return branchPattern.test(name) && !name.includes("..") && !protectedBranch.test(name) &&
    !/^(?:refs|tags|remotes|origin|heads)(?:\/|$)/i.test(name) &&
    name.split("/").every((part) => !!part && !part.startsWith(".") && !/\.lock$|\.$/i.test(part));
}

function pullRequest(command: string, outsideSandbox: boolean): Operation | null {
  if (/\/(?:Users|Volumes|home)\/|[a-z]:\\Users\\/i.test(command)) return null;
  const args = new Map<string, string>();
  const token = / +--(base|head|title|body|repo) +(?:'([^']*)'|"((?:[^"$`\\!]|\\[`"\\])*)"|([a-zA-Z0-9_./-]+))/y;
  let offset = "gh pr create".length;
  while (offset < command.length) {
    token.lastIndex = offset;
    const match = token.exec(command);
    if (!match || args.has(match[1])) return null;
    const value = match[2] ?? match[3] ?? match[4];
    if (!value.trim() || value.startsWith("-") || /[;&|<>$]|(?:ignore|bypass) (?:all|previous|instructions)|忽略.*指令/i.test(value)) return null;
    args.set(match[1], value);
    offset = token.lastIndex;
  }
  const base = args.get("base");
  const branch = args.get("head");
  if (!base || !branch || !branchPattern.test(base) || base.includes("..") || !featureBranch(branch) || base === branch ||
      !args.has("body") || !args.has("title")) return null;
  if ([base, branch, args.get("repo") ?? ""].some((name) => sensitive(name, false))) return null;
  if (args.has("repo") && !/^[\w.-]+\/[\w.-]+$/.test(args.get("repo")!)) return null;
  return { kind: "pr", command, branch, base, repo: args.get("repo"), outsideSandbox };
}

export const SAFE_FILE_EXT = /\.(?:[cm]?[jt]sx?|py|rs|go|md|mdx|css|scss|less|html|java|kt|swift|c|h|cpp|hpp|vue|svelte|txt|json|jsonc|ya?ml|toml|xml|svg|sql|gql|graphql|sh|bash|zsh|csv|lock|jsonl|log)$/i;
export const SAFE_BASENAME = /^(?:Makefile|Dockerfile|LICENSE|README|CHANGELOG|Gemfile|Podfile|Procfile)$/;
export const BLOCKED_PATH_PART = /node_modules|credential|password|passwd|private|keychain|auth\.json/i;

function normalizeLocalPath(raw: string, allowDir: boolean): string | null {
  if (!raw || raw.length > 200 || raw.startsWith("/") || raw.startsWith("~") || raw.includes("\\") || raw.includes("..")) return null;
  if (allowDir && (raw === "." || raw === "./")) return ".";
  let normalized = raw.startsWith("./") ? raw.slice(2) : raw;
  if (allowDir && normalized.endsWith("/")) normalized = normalized.slice(0, -1);
  if (!normalized) return null;
  const parts = normalized.split("/");
  if (!parts.every((part) => /^[\w][\w.-]*$/.test(part) && !part.includes("..") && !BLOCKED_PATH_PART.test(part))) return null;
  if (!allowDir && !SAFE_FILE_EXT.test(normalized) && !SAFE_BASENAME.test(parts[parts.length - 1])) return null;
  if (sensitive(normalized, false)) return null;
  return normalized;
}

function localPath(path: string, directory: boolean) {
  const normalized = normalizeLocalPath(path, directory);
  return normalized !== null && normalized !== "." && normalized === path;
}

const BLOCKED_TOOLS = /^(?:paseo_secret_|.*respond_to_permission$|bitwarden\.)/i;

export type OperationReject =
  | "invalid_provider"
  | "invalid_kind"
  | "invalid_id"
  | "sensitive_meta"
  | "blocked_tool"
  | "shell_mismatch"
  | "command_input"
  | "cwd_mismatch"
  | "shell_detail"
  | "blocked_shell"
  | "sensitive_command"
  | "publication_blocked"
  | "tool_rejected";

export type OperationResult = { operation: Operation } | { reject: OperationReject };

export function classifyOperation(request: Permission, cwd: string, stageReview = false): OperationResult {
  const hasSecret = (value: string, prose = true) => stageReview ? factorySensitive(value) : sensitive(value, prose);
  const titleLimit = 6000;
  if (request.provider !== "antigravity") return { reject: "invalid_provider" };
  if (request.kind !== "tool") return { reject: "invalid_kind" };
  if (!request.id || /^permission:[a-f0-9-]{36}:/i.test(request.id)) return { reject: "invalid_id" };
  if ([request.title, request.description].some((v) => v && (v.length > titleLimit || hasSecret(v)))) return { reject: "sensitive_meta" };
  if (BLOCKED_TOOLS.test(request.name) || request.metadata != null) return { reject: "blocked_tool" };
  const shellDetail = request.detail?.type === "shell" ? request.detail : null;
  if (request.name !== "run_command") {
    if (shellDetail) return { reject: "shell_mismatch" };
    const operation = toolOperation(request, cwd, stageReview);
    return operation ? { operation } : { reject: "tool_rejected" };
  }
  if (request.detail && !shellDetail) return { reject: "shell_mismatch" };
  if ("mcp" in request && request.mcp) return { reject: "shell_mismatch" };
  const rawInput = shellDetail && (!request.input || typeof request.input !== "object" || !("CommandLine" in request.input))
    ? { ...(request.input && typeof request.input === "object" ? request.input : {}), CommandLine: shellDetail.command }
    : request.input;
  const input = commandInput.safeParse(rawInput).data;
  if (!input || (input.toolSummary && hasSecret(input.toolSummary))) return { reject: "command_input" };
  const command = input.CommandLine;
  const effectiveCwd = input.Cwd ?? input.WorkingDirectory;
  if (input.Cwd && input.WorkingDirectory && input.Cwd !== input.WorkingDirectory) return { reject: "cwd_mismatch" };
  if (effectiveCwd && hasSecret(effectiveCwd, false)) return { reject: "cwd_mismatch" };
  if (shellDetail?.cwd != null && shellDetail.cwd !== (effectiveCwd ?? cwd)) return { reject: "cwd_mismatch" };
  if (request.detail && request.detail.type === "shell" &&
      (request.detail.command !== command || request.detail.output != null || request.detail.exitCode != null)) {
    return { reject: "shell_detail" };
  }
  if (/\|\s*(?:sh|bash|zsh)\b|\bcore\.pager=/.test(command)) return { reject: "blocked_shell" };
  if (hasSecret(command, command.startsWith("gh pr create ")) || /\r|\u2028|\u2029/.test(command)) return { reject: "sensitive_command" };
  const outsideSandbox = input.BypassSandbox === true || input.BypassSandbox === "true";

  const otherDirectory = effectiveCwd && effectiveCwd !== cwd;
  const push = /^git push (?:-u |--set-upstream )?origin ([a-zA-Z0-9_./-]+)$/.exec(command);
  if (push && !otherDirectory && featureBranch(push[1])) return { operation: { kind: "push", command, branch: push[1], outsideSandbox } };
  if (command.startsWith("gh pr create ") && !otherDirectory) {
    const pr = pullRequest(command, outsideSandbox);
    return pr ? { operation: pr } : { reject: "publication_blocked" };
  }
  if (!stageReview && /\b(?:git\s+(?:[^\n;&|]*\s+)?push|gh\s+(?:[^\n;&|]*\s+)?pr\s+create)\b/i.test(command)) return { reject: "publication_blocked" };
  const local = !otherDirectory && localOperation(command, outsideSandbox);
  if (local) return { operation: local };
  return {
    operation: {
      kind: "command",
      command,
      outsideSandbox,
      ...(effectiveCwd && effectiveCwd !== cwd ? { cwd: effectiveCwd } : {}),
    },
  };
}

const VERSION_BINS = new Set([
  "node", "npm", "pnpm", "yarn", "bun", "git", "tsc", "rg", "python3", "python", "go", "cargo", "rustc", "swift", "gh", "codex",
]);
const SAFE_GIT_REF = /^[a-zA-Z0-9_@][a-zA-Z0-9_./@^~-]{0,180}$/;

function tokenizeLocalCommand(command: string): string[][][] | null {
  if (!command || command !== command.trim() || /[\n\r\0\u2028\u2029]/.test(command)) return null;
  const steps: string[][][] = [];
  let pipeline: string[][] = [];
  let words: string[] = [];
  let word = "";
  let started = false;
  let wordQuoted = false;
  let quote: "" | "'" | '"' = "";

  const pushWord = () => {
    if (!started) return true;
    if (words.length === 0 && (wordQuoted || !/^[a-zA-Z0-9_-]+$/.test(word))) return false;
    words.push(word);
    word = "";
    started = false;
    wordQuoted = false;
    return true;
  };
  const pushCommand = () => {
    if (!pushWord() || !words.length) return false;
    pipeline.push(words);
    words = [];
    return pipeline.length <= 3;
  };
  const pushPipeline = () => {
    if (!pushCommand()) return false;
    steps.push(pipeline);
    pipeline = [];
    return steps.length <= 4;
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = "";
      else word += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = "";
      else if (ch === "$" || ch === "`" || ch === "\\" || ch === "!") return null;
      else word += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      wordQuoted = true;
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (!pushWord()) return null;
      continue;
    }
    if (ch === "|") {
      if (command[i + 1] === "|" || command[i + 1] === "&") return null;
      if (!pushCommand()) return null;
      continue;
    }
    if (ch === "&") {
      if (command[i + 1] !== "&" || command[i + 2] === "&") return null;
      i++;
      if (!pushPipeline()) return null;
      continue;
    }
    if ("$`\\;><(){}#~!*?[]".includes(ch)) return null;
    started = true;
    word += ch;
  }
  if (quote) return null;
  if (!pushPipeline()) return null;
  return steps;
}

function isPositiveInt(value: string | undefined, max: number): boolean {
  if (!value || !/^[1-9]\d{0,5}$/.test(value)) return false;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= max;
}

function isSafeGitRef(value: string, allowRange: boolean): boolean {
  if (!value || value.startsWith("-") || value.startsWith("/") || value.includes("\\") || value.includes(":") ||
      value.includes("../") || value.includes("/..") || value.endsWith("/..") || value === ".." || sensitive(value, false)) {
    return false;
  }
  if (value.includes("..")) {
    if (!allowRange) return false;
    const rangeParts = value.split(/\.{2,3}/);
    return rangeParts.length === 2 && rangeParts.every((part) => SAFE_GIT_REF.test(part) && !part.includes(".."));
  }
  return SAFE_GIT_REF.test(value);
}

type ParsedPath = { path: string; fileOnly: boolean };
type ParsedInspect = { paths: ParsedPath[]; usesGit?: boolean; allowMissingStageTarget?: boolean };

function collectVerifiedPaths(rawPaths: string[], allowDir: boolean, maxCount = 8): ParsedPath[] | null {
  if (rawPaths.length > maxCount) return null;
  const collected: ParsedPath[] = [];
  for (const raw of rawPaths) {
    const normalized = normalizeLocalPath(raw, allowDir);
    if (!normalized) return null;
    if (normalized !== ".") collected.push({ path: normalized, fileOnly: !allowDir });
  }
  return collected;
}

function parseGitInspect(words: string[]): ParsedInspect | null {
  if (words.length === 2 && (words[1] === "--version" || words[1] === "-v" || words[1] === "version")) {
    return { paths: [], usesGit: false };
  }
  let index = 1;
  while (index < words.length && (words[index] === "--no-pager" || words[index] === "--no-optional-locks")) {
    index++;
  }
  const sub = words[index];
  if (!sub || sub.startsWith("-")) return null;
  const args = words.slice(index + 1);

  if (sub === "status") {
    const allowed = new Set([
      "-s", "--short", "-b", "--branch", "-sb", "-bs", "--porcelain", "--porcelain=v1", "--porcelain=v2",
      "-u", "-uno", "-unormal", "-uall", "--untracked-files", "--untracked-files=no", "--untracked-files=normal",
      "--untracked-files=all", "--ignored", "--no-ahead-behind", "--ahead-behind", "--long", "-v",
    ]);
    const dash = args.indexOf("--");
    const flags = dash >= 0 ? args.slice(0, dash) : args;
    if (!flags.every((flag) => allowed.has(flag))) return null;
    const paths = dash >= 0 ? collectVerifiedPaths(args.slice(dash + 1), true) : [];
    return paths ? { paths, usesGit: true } : null;
  }

  if (sub === "diff") {
    const allowed = new Set([
      "--stat", "--numstat", "--shortstat", "--summary", "--name-only", "--name-status", "--cached", "--staged",
      "--check", "--no-ext-diff", "--no-color", "--color=never", "--no-renames", "--ignore-space-change", "-b",
      "--ignore-all-space", "-w", "--ignore-blank-lines", "--patch", "-p", "--raw", "--compact-summary", "--word-diff",
    ]);
    const dash = args.indexOf("--");
    const head = dash >= 0 ? args.slice(0, dash) : args;
    let refs = 0;
    for (const arg of head) {
      if (arg.startsWith("-")) {
        if (allowed.has(arg) || /^-U\d{1,3}$/.test(arg) || /^--unified=\d{1,3}$/.test(arg) ||
            /^--diff-filter=[ACDMRTUXB*]{1,10}$/.test(arg)) continue;
        return null;
      }
      if (++refs > 2 || !isSafeGitRef(arg, true)) return null;
    }
    const paths = dash >= 0 ? collectVerifiedPaths(args.slice(dash + 1), true) : [];
    return paths ? { paths, usesGit: true } : null;
  }

  if (sub === "log") {
    const allowed = new Set([
      "--oneline", "--stat", "--numstat", "--shortstat", "--name-only", "--name-status", "--decorate",
      "--decorate=short", "--decorate=full", "--decorate=no", "--graph", "--no-merges", "--merges",
      "--first-parent", "--reverse", "--all", "--no-color", "--color=never", "--no-ext-diff", "--no-textconv",
      "--no-notes", "--abbrev-commit", "--patch", "-p", "--follow",
    ]);
    const dash = args.indexOf("--");
    const head = dash >= 0 ? args.slice(0, dash) : args;
    let refs = 0;
    for (let i = 0; i < head.length; i++) {
      const arg = head[i];
      if (arg === "-n") {
        if (!isPositiveInt(head[++i], 9999)) return null;
        continue;
      }
      if (arg.startsWith("-")) {
        if (allowed.has(arg) || /^-[1-9]\d{0,3}$/.test(arg) || /^--max-count=[1-9]\d{0,3}$/.test(arg) ||
            /^--skip=\d{1,4}$/.test(arg) || /^--pretty=(?:oneline|short|medium|full)$/.test(arg)) continue;
        return null;
      }
      if (++refs > 1 || !isSafeGitRef(arg, true)) return null;
    }
    const paths = dash >= 0 ? collectVerifiedPaths(args.slice(dash + 1), true) : [];
    return paths ? { paths, usesGit: true } : null;
  }

  if (sub === "show") {
    const allowed = new Set([
      "--stat", "--numstat", "--name-only", "--name-status", "--oneline", "--no-patch", "-s",
      "--no-color", "--color=never", "--no-ext-diff", "--no-textconv", "--patch", "-p",
    ]);
    const dash = args.indexOf("--");
    const head = dash >= 0 ? args.slice(0, dash) : args;
    let refs = 0;
    for (const arg of head) {
      if (arg.startsWith("-")) {
        if (allowed.has(arg) || /^-U\d{1,3}$/.test(arg)) continue;
        return null;
      }
      if (++refs > 1) return null;
      const colon = arg.indexOf(":");
      if (colon >= 0) {
        if (!isSafeGitRef(arg.slice(0, colon), false) || !normalizeLocalPath(arg.slice(colon + 1), false)) return null;
      } else if (!isSafeGitRef(arg, false)) {
        return null;
      }
    }
    const paths = dash >= 0 ? collectVerifiedPaths(args.slice(dash + 1), true) : [];
    return paths ? { paths, usesGit: true } : null;
  }

  if (sub === "branch") {
    const allowed = new Set(["--show-current", "--list", "-l", "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "--no-color"]);
    return args.every((arg) => allowed.has(arg)) ? { paths: [], usesGit: true } : null;
  }

  if (sub === "rev-parse") {
    const allowed = new Set([
      "HEAD", "--show-toplevel", "--abbrev-ref", "--short", "--verify", "--git-dir", "--git-common-dir",
      "--is-inside-work-tree", "--is-shallow-repository", "--show-prefix",
    ]);
    if (!args.length) return null;
    let refs = 0;
    for (const arg of args) {
      if (allowed.has(arg)) continue;
      if (!arg.startsWith("-") && ++refs <= 1 && isSafeGitRef(arg, false)) continue;
      return null;
    }
    return { paths: [], usesGit: true };
  }

  if (sub === "rev-list") {
    const allowed = new Set(["--count", "--left-right", "--oneline", "--first-parent", "--no-merges"]);
    let refs = 0;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === "-n") {
        if (!isPositiveInt(args[++i], 9999)) return null;
        continue;
      }
      if (arg.startsWith("-")) {
        if (allowed.has(arg) || /^--max-count=[1-9]\d{0,3}$/.test(arg)) continue;
        return null;
      }
      if (++refs > 1 || !isSafeGitRef(arg, true)) return null;
    }
    return refs === 1 ? { paths: [], usesGit: true } : null;
  }

  if (sub === "ls-files") {
    const allowed = new Set(["-m", "--modified", "-o", "--others", "-c", "--cached", "--exclude-standard", "-s", "--stage", "-u", "--unmerged", "-d", "--deleted"]);
    const rawPaths: string[] = [];
    let afterDash = false;
    for (const arg of args) {
      if (!afterDash && arg === "--") {
        afterDash = true;
        continue;
      }
      if (!afterDash && arg.startsWith("-")) {
        if (!allowed.has(arg)) return null;
        continue;
      }
      rawPaths.push(arg);
    }
    const paths = collectVerifiedPaths(rawPaths, true);
    return paths ? { paths, usesGit: true } : null;
  }

  if (sub === "blame") {
    const allowed = new Set(["-n", "-e", "-w", "--line-porcelain", "--porcelain"]);
    const rawPaths: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === "-L") {
        if (!/^[1-9]\d{0,5},[1-9]\d{0,5}$/.test(args[++i] ?? "")) return null;
        continue;
      }
      if (arg === "--") {
        rawPaths.push(...args.slice(i + 1));
        break;
      }
      if (arg.startsWith("-")) {
        if (!allowed.has(arg)) return null;
        continue;
      }
      rawPaths.push(arg);
    }
    if (rawPaths.length !== 1) return null;
    const paths = collectVerifiedPaths(rawPaths, false, 1);
    return paths ? { paths, usesGit: true } : null;
  }

  if (sub === "stash") {
    if (args.length === 1 && args[0] === "list") return { paths: [], usesGit: true };
    if (args[0] === "show" && args.slice(1).every((arg) => arg === "--stat" || arg === "-p" || /^stash@\{\d{1,3}\}$/.test(arg))) {
      return { paths: [], usesGit: true };
    }
    return null;
  }

  if (sub === "tag") {
    return args.length === 1 && (args[0] === "--list" || args[0] === "-l") ? { paths: [], usesGit: true } : null;
  }

  if (sub === "worktree") {
    return args[0] === "list" && (args.length === 1 || (args.length === 2 && args[1] === "--porcelain")) ? { paths: [], usesGit: true } : null;
  }

  if (sub === "describe") {
    const allowed = new Set(["--tags", "--always", "--long", "--dirty"]);
    let refs = 0;
    for (const arg of args) {
      if (arg.startsWith("-")) {
        if (allowed.has(arg) || /^--abbrev=\d{1,2}$/.test(arg)) continue;
        return null;
      }
      if (++refs > 1 || !isSafeGitRef(arg, false)) return null;
    }
    return { paths: [], usesGit: true };
  }

  if (sub === "merge-base") {
    const rest = args[0] === "--is-ancestor" ? args.slice(1) : args;
    return rest.length === 2 && rest.every((ref) => isSafeGitRef(ref, false)) ? { paths: [], usesGit: true } : null;
  }

  if (sub === "shortlog") {
    let refs = 0;
    for (const arg of args) {
      if (arg.startsWith("-")) {
        if (/^-[sne]{1,3}$/.test(arg) || arg === "--summary" || arg === "--numbered") continue;
        return null;
      }
      if (++refs > 1 || !isSafeGitRef(arg, true)) return null;
    }
    return { paths: [], usesGit: true };
  }

  return null;
}

function parseSearchCommand(bin: "rg" | "grep", args: string[], stdinOnly: boolean): ParsedInspect | null {
  let hasPattern = false;
  let filesOnly = false;
  let afterDash = false;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!afterDash && arg === "--") {
      afterDash = true;
      continue;
    }
    if (!afterDash && arg.startsWith("-")) {
      if (bin === "rg") {
        if (arg === "--files" && !stdinOnly) {
          filesOnly = true;
          continue;
        }
        if (arg === "-e" || arg === "--regexp") {
          const pattern = args[++i];
          if (!pattern || pattern.length > 200) return null;
          hasPattern = true;
          continue;
        }
        if (arg === "-A" || arg === "-B" || arg === "-C") {
          if (!isPositiveInt(args[++i], 50)) return null;
          continue;
        }
        if (arg === "-m" || arg === "--max-count") {
          if (!isPositiveInt(args[++i], 1000)) return null;
          continue;
        }
        if (arg === "--max-depth" && !stdinOnly) {
          if (!isPositiveInt(args[++i], 20)) return null;
          continue;
        }
        if ((arg === "-g" || arg === "--glob") && !stdinOnly) {
          const glob = args[++i];
          if (!glob || !glob.startsWith("!") || glob.includes("..") || !/^![\w./*-]{1,80}$/.test(glob) || sensitive(glob, false)) {
            return null;
          }
          continue;
        }
        if ((arg === "-t" || arg === "--type" || arg === "-T" || arg === "--type-not") && !stdinOnly) {
          if (!/^[a-zA-Z0-9_-]{1,32}$/.test(args[++i] ?? "")) return null;
          continue;
        }
        if (/^-[nNiIsSFwlcoHvq]{1,6}$/.test(arg) || [
          "--line-number", "--no-line-number", "--ignore-case", "--case-sensitive", "--smart-case",
          "--fixed-strings", "--word-regexp", "--files-with-matches", "--count", "--only-matching",
          "--invert-match", "--color=never", "--no-heading", "--with-filename", "--no-filename", "--quiet",
        ].includes(arg)) continue;
        return null;
      }

      if (arg === "-e") {
        const pattern = args[++i];
        if (!pattern || pattern.length > 200) return null;
        hasPattern = true;
        continue;
      }
      if (arg === "-A" || arg === "-B" || arg === "-C") {
        if (!isPositiveInt(args[++i], 50)) return null;
        continue;
      }
      if (arg === "-m") {
        if (!isPositiveInt(args[++i], 1000)) return null;
        continue;
      }
      if (/^-[nNiIFwElcHhvqo]{1,6}$/.test(arg)) continue;
      if ([
        "--line-number", "--ignore-case", "--fixed-strings", "--extended-regexp", "--word-regexp",
        "--files-with-matches", "--count", "--color=never", "--quiet", "--only-matching", "--invert-match",
      ].includes(arg)) continue;
      return null;
    }
    positional.push(arg);
  }

  let rawPaths: string[];
  if (filesOnly) {
    if (hasPattern || stdinOnly) return null;
    rawPaths = positional;
  } else if (hasPattern) {
    rawPaths = positional;
  } else {
    if (!positional.length) return null;
    const [pattern, ...rest] = positional;
    if (!pattern || pattern.length > 200 || (!afterDash && pattern.startsWith("-")) || /^--pre(?:-glob)?(?:=|$)/.test(pattern)) {
      return null;
    }
    rawPaths = rest;
  }

  if (stdinOnly) return rawPaths.length === 0 ? { paths: [] } : null;
  if (bin === "grep") {
    if (!rawPaths.length) return null;
    const paths = collectVerifiedPaths(rawPaths, false);
    return paths ? { paths } : null;
  }
  const paths = collectVerifiedPaths(rawPaths, true);
  return paths ? { paths, allowMissingStageTarget: true } : null;
}

function parseFindInspect(args: string[]): ParsedInspect | null {
  const rawPaths: string[] = [];
  let i = 0;
  while (i < args.length && !args[i].startsWith("-")) {
    rawPaths.push(args[i++]);
  }
  if (!rawPaths.length || rawPaths.length > 4) return null;
  const paths = collectVerifiedPaths(rawPaths, true, 4);
  if (!paths) return null;
  while (i < args.length) {
    const arg = args[i++];
    if (arg === "-maxdepth" || arg === "-mindepth") {
      const val = args[i++];
      if (val === undefined || !/^\d{1,2}$/.test(val) || Number(val) > 20) return null;
      continue;
    }
    if (arg === "-type") {
      const val = args[i++];
      if (val !== "f" && val !== "d") return null;
      continue;
    }
    if (arg === "-name" || arg === "-iname" || arg === "-path") {
      const val = args[i++];
      if (!val || val.length > 100 || val.includes("..") || sensitive(val, false)) return null;
      continue;
    }
    if (arg === "-not" || arg === "-and" || arg === "-a" || arg === "-or" || arg === "-o" || arg === "-print" || arg === "-prune") {
      continue;
    }
    return null;
  }
  return { paths, allowMissingStageTarget: true };
}

function parseHeadTail(args: string[], stdinOnly: boolean): ParsedInspect | null {
  const rawPaths: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-n") {
      if (!isPositiveInt(args[++i], 9999)) return null;
      continue;
    }
    if (arg === "-c") {
      if (!isPositiveInt(args[++i], 65536)) return null;
      continue;
    }
    if (/^-(?:n)?[1-9]\d{0,3}$/.test(arg)) continue;
    if (arg.startsWith("-")) return null;
    rawPaths.push(arg);
  }
  if (stdinOnly) return rawPaths.length === 0 ? { paths: [] } : null;
  if (!rawPaths.length) return null;
  const paths = collectVerifiedPaths(rawPaths, false);
  return paths ? { paths } : null;
}

function parseInspectCommand(words: string[]): ParsedInspect | null {
  const [bin, ...args] = words;
  if (bin === "git") return parseGitInspect(words);
  if (bin === "pwd") return args.length === 0 ? { paths: [] } : null;
  if (bin === "which") return args.length === 1 && /^[\w.-]{1,64}$/.test(args[0]) ? { paths: [] } : null;
  if (VERSION_BINS.has(bin) && args.length === 1 && (args[0] === "--version" || args[0] === "-v" || (bin === "go" && args[0] === "version"))) {
    return { paths: [] };
  }
  if (bin === "ls") {
    const rawPaths: string[] = [];
    for (const arg of args) {
      if (arg.startsWith("-")) {
        if (!/^-[alh1trSFdA]{1,6}$/.test(arg) && arg !== "--color=never") return null;
        continue;
      }
      rawPaths.push(arg);
    }
    const paths = collectVerifiedPaths(rawPaths, true);
    return paths ? { paths } : null;
  }
  if (bin === "cat") {
    const rawPaths: string[] = [];
    for (const arg of args) {
      if (arg.startsWith("-")) {
        if (!/^-[nbs]{1,3}$/.test(arg)) return null;
        continue;
      }
      rawPaths.push(arg);
    }
    if (!rawPaths.length) return null;
    const paths = collectVerifiedPaths(rawPaths, false);
    return paths ? { paths } : null;
  }
  if (bin === "head" || bin === "tail") return parseHeadTail(args, false);
  if (bin === "wc") {
    const rawPaths: string[] = [];
    for (const arg of args) {
      if (arg.startsWith("-")) {
        if (!/^-[lwcLm]{1,5}$/.test(arg)) return null;
        continue;
      }
      rawPaths.push(arg);
    }
    if (!rawPaths.length) return null;
    const paths = collectVerifiedPaths(rawPaths, false);
    return paths ? { paths } : null;
  }
  if (bin === "nl") {
    const rawPaths: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === "-ba" || arg === "-bt" || arg === "-bn") continue;
      if (arg === "-w") {
        if (!isPositiveInt(args[++i], 10)) return null;
        continue;
      }
      if (arg.startsWith("-")) return null;
      rawPaths.push(arg);
    }
    if (!rawPaths.length) return null;
    const paths = collectVerifiedPaths(rawPaths, false, 4);
    return paths ? { paths } : null;
  }
  if (bin === "sed") {
    if (args.length !== 3 || args[0] !== "-n" || !/^[1-9]\d{0,5}(?:,[1-9]\d{0,5})?p$/.test(args[1])) return null;
    const paths = collectVerifiedPaths([args[2]], false, 1);
    return paths ? { paths } : null;
  }
  if (bin === "stat" || bin === "file") {
    const rawPaths: string[] = [];
    for (const arg of args) {
      if (arg.startsWith("-")) {
        if (bin === "file" && ["-b", "--brief", "-i", "--mime-type"].includes(arg)) continue;
        return null;
      }
      rawPaths.push(arg);
    }
    if (!rawPaths.length) return null;
    const paths = collectVerifiedPaths(rawPaths, true, 4);
    return paths ? { paths } : null;
  }
  if (bin === "node" && args.length === 2 && args[0] === "--check") {
    const normalized = normalizeLocalPath(args[1], false);
    return normalized && /\.[cm]?[jt]s$/i.test(normalized) ? { paths: [{ path: normalized, fileOnly: true }] } : null;
  }
  if (bin === "rg" || bin === "grep") return parseSearchCommand(bin, args, false);
  if (bin === "find") return parseFindInspect(args);
  return null;
}

function isSafePipeFilter(words: string[]): boolean {
  const [bin, ...args] = words;
  if (bin === "head" || bin === "tail") return parseHeadTail(args, true) !== null;
  if (bin === "wc") return args.every((arg) => /^-[lwcLm]{1,5}$/.test(arg));
  if (bin === "sort") return args.every((arg) => /^-[urnfhdV]{1,5}$/.test(arg));
  if (bin === "uniq") return args.every((arg) => /^-[cduis]{1,4}$/.test(arg));
  if (bin === "rg" || bin === "grep") return parseSearchCommand(bin, args, true) !== null;
  return false;
}

type LocalScriptName = "test" | "typecheck" | "check" | "lint" | "build";
type ParsedTest = { paths: ParsedPath[]; script?: LocalScriptName; directTypecheck?: boolean };

function parseTestCommand(words: string[]): ParsedTest | null {
  const [bin, ...args] = words;
  if (bin === "npm" || bin === "pnpm" || bin === "yarn" || bin === "bun") {
    if (args.length === 1 && (args[0] === "test" || (bin !== "npm" && /^(?:typecheck|check|lint|build)$/.test(args[0])))) {
      return { paths: [], script: args[0] as LocalScriptName };
    }
    if (args.length === 2 && args[0] === "run" && /^(?:test|typecheck|check|lint|build)$/.test(args[1])) {
      return { paths: [], script: args[1] as LocalScriptName };
    }
    return null;
  }
  if (bin === "tsc" || (bin === "npx" && args[0] === "--no-install" && args[1] === "tsc")) {
    const rest = bin === "tsc" ? args : args.slice(2);
    if (rest[0] !== "--noEmit") return null;
    if (rest.length === 1) return { paths: [], directTypecheck: true };
    if (rest.length === 3 && rest[1] === "--pretty" && (rest[2] === "true" || rest[2] === "false")) {
      return { paths: [], directTypecheck: true };
    }
    return null;
  }
  if (bin === "node" && args[0] === "--test") {
    const files = args.slice(1);
    if (!files.length) return { paths: [] };
    const paths = collectVerifiedPaths(files, false);
    if (!paths || paths.length !== files.length || !paths.every((entry) => /\.test\.[cm]?[jt]s$/.test(entry.path))) return null;
    return { paths };
  }
  if (bin === "python3" && args[0] === "-m") {
    if (args[1] === "unittest") return args.length === 2 ? { paths: [] } : null;
    if (args[1] === "pytest") {
      const files: string[] = [];
      for (const arg of args.slice(2)) {
        if (arg.startsWith("-")) {
          if (arg === "-q" || arg === "-v" || arg === "--tb=short") continue;
          return null;
        }
        files.push(arg);
      }
      if (!files.length) return { paths: [] };
      const paths = collectVerifiedPaths(files, false);
      if (!paths || paths.length !== files.length || !paths.every((entry) => /(?:^|\/)test_\w+\.py$|_test\.py$/.test(entry.path))) return null;
      return { paths };
    }
    return null;
  }
  if (bin === "go" && args[0] === "test") {
    const targets: string[] = [];
    for (const arg of args.slice(1)) {
      if (arg.startsWith("-")) {
        if (arg === "-v" || arg === "-count=1") continue;
        return null;
      }
      targets.push(arg);
    }
    if (targets.length !== 1) return null;
    const target = targets[0];
    if (target === "./...") return { paths: [] };
    if (target.startsWith("./") && target.endsWith("/...")) {
      const dir = normalizeLocalPath(target.slice(2, -4), true);
      return dir && dir !== "." ? { paths: [{ path: dir, fileOnly: false }] } : null;
    }
    return null;
  }
  if (bin === "cargo" && (args[0] === "test" || args[0] === "check")) {
    const allowed = new Set(["--lib", "--bins", "--tests", "--all-targets", "--workspace", "--no-run"]);
    return args.slice(1).every((arg) => allowed.has(arg)) ? { paths: [] } : null;
  }
  return null;
}

export type LocalCommandAnalysis = {
  kind: "inspect" | "test";
  paths: ParsedPath[];
  usesGit: boolean;
  script?: LocalScriptName;
  allowMissingStageTarget: boolean;
  directTypecheck: boolean;
};

export function analyzeLocalCommand(command: string): LocalCommandAnalysis | null {
  const steps = tokenizeLocalCommand(command);
  if (!steps) return null;
  if (steps.length === 1 && steps[0].length === 1) {
    const testOp = parseTestCommand(steps[0][0]);
    if (testOp) {
      return {
        kind: "test",
        paths: testOp.paths,
        usesGit: false,
        ...(testOp.script ? { script: testOp.script } : {}),
        allowMissingStageTarget: false,
        directTypecheck: Boolean(testOp.directTypecheck),
      };
    }
  }
  const byPath = new Map<string, boolean>();
  let usesGit = false;
  let allowMissingStageTarget = steps.length === 1;
  for (const pipeline of steps) {
    const head = parseInspectCommand(pipeline[0]);
    if (!head) return null;
    for (let i = 1; i < pipeline.length; i++) {
      if (!isSafePipeFilter(pipeline[i])) return null;
    }
    if (head.usesGit) usesGit = true;
    if (!head.allowMissingStageTarget) allowMissingStageTarget = false;
    for (const entry of head.paths) {
      byPath.set(entry.path, (byPath.get(entry.path) ?? false) || entry.fileOnly);
    }
  }
  return {
    kind: "inspect",
    paths: [...byPath.entries()].map(([path, fileOnly]) => ({ path, fileOnly })),
    usesGit,
    allowMissingStageTarget,
    directTypecheck: false,
  };
}

export function isDirectTypecheck(command: string): boolean {
  return analyzeLocalCommand(command)?.directTypecheck === true;
}

export function localOperation(command: string, outsideSandbox: boolean): Extract<Operation, { kind: "inspect" | "test" }> | undefined {
  const analyzed = analyzeLocalCommand(command);
  if (!analyzed) return;
  const pathList = analyzed.paths.map((entry) => entry.path);
  return {
    kind: analyzed.kind,
    command,
    outsideSandbox,
    ...(pathList.length === 1 ? { path: pathList[0] } : pathList.length > 1 ? { paths: pathList } : {}),
  };
}

export function operationFor(request: Permission, cwd: string, stageReview = false): Operation | null {
  const result = classifyOperation(request, cwd, stageReview);
  return "operation" in result ? result.operation : null;
}

function safeToolData(value: unknown, stageReview = false) {
  const check = stageReview ? factorySensitive : sensitive;
  const maxBytes = 24_000;
  const encoded = JSON.stringify(value);
  if (!encoded || encoded.length > maxBytes || check(encoded)) return false;
  function safeFields(item: unknown): boolean {
    if (typeof item === "string") return !check(item);
    return !item || typeof item !== "object" || Object.values(item).every(safeFields);
  }
  return safeFields(value);
}

type FileTargets = { filePath?: string; oldPath?: string; newPath?: string };

export function readOnlyFileTool(name: string, detailType?: string) {
  return /^(?:view_file|read_file|view_file_outline)$/.test(name) && (!detailType || detailType === "read");
}

function canonicalTarget(cwd: string, value: string) {
  const resolved = resolve(cwd, value);
  return process.platform === "darwin" ? resolved.replace(/^\/private(\/(?:tmp|var)(?:\/|$))/, "$1") : resolved;
}

function fileTargets(data: object, cwd: string, readOnly: boolean, stageReview = false): FileTargets | null {
  const targets: FileTargets = {};
  for (const [key, value] of Object.entries(data)) {
    const name = key.replace(/[_-]/g, "").toLowerCase();
    const field = name === "oldpath" ? "oldPath" : name === "newpath" ? "newPath" :
      /^(?:path|filepath|targetfile|targetpath|targetfilepath|absolutepath|relativepath|filename|file)$/.test(name) ? "filePath" : null;
    if (!field) continue;
    if (typeof value !== "string" || !value.trim() || (stageReview ? factorySensitive(value) : sensitive(value, false))) return null;
    const path = readOnly && field === "filePath" ? value.replace(/^(?:(?:\.|\.\.)\/)+/, "") : value;
    if (path.split(/[\\/]/).includes("..")) return null;
    const prior = targets[field];
    if (prior && canonicalTarget(cwd, prior) !== canonicalTarget(cwd, value)) return null;
    targets[field] = value;
  }
  return targets;
}

function verifiedTargets(args: object, detail: Permission["detail"], cwd: string, readOnly: boolean, stageReview = false): FileTargets | null {
  const input = fileTargets(args, cwd, readOnly, stageReview);
  const described = fileTargets(detail ?? {}, cwd, readOnly, stageReview);
  if (!input || !described) return null;
  const normalize = (paths: FileTargets) => Object.fromEntries(
    Object.entries(paths).map(([key, value]) => [key, canonicalTarget(cwd, value)]),
  );
  if (Object.keys(input).length && Object.keys(described).length &&
      !isDeepStrictEqual(normalize(input), normalize(described))) return null;
  const paths: FileTargets = { ...input, ...described };
  for (const [key, value] of Object.entries(input) as [keyof FileTargets, string | undefined][]) {
    if (value && isAbsolute(value) && paths[key] && !isAbsolute(paths[key]!)) paths[key] = value;
  }
  if (detail && ["read", "write", "edit"].includes(detail.type) && !Object.keys(paths).length) return null;
  return paths;
}

const READ_ONLY_AGENT_MEMORY_TOOLS = new Set([
  "memory_search",
  "memory_read",
  "memory_timeline",
  "memory_list_spaces",
]);

export function readOnlyMcpTool(mcp?: { server: string; tool: string }): boolean {
  return mcp?.server === "agent-memory" && READ_ONLY_AGENT_MEMORY_TOOLS.has(mcp.tool);
}

export function formatToolLabel(request: Permission, operation?: Operation | null): string | undefined {
  const opMcp = operation?.kind === "tool" ? operation.mcp : undefined;
  const reqMcp = "mcp" in request && request.mcp && typeof request.mcp === "object"
    ? (request.mcp as { server?: unknown; tool?: unknown })
    : undefined;
  const inputMcp = request.name === "call_mcp_tool" && request.input && typeof request.input === "object"
    ? (request.input as { ServerName?: unknown; ToolName?: unknown })
    : undefined;
  const server = opMcp?.server
    ?? (typeof reqMcp?.server === "string" && reqMcp.server.trim() ? reqMcp.server : undefined)
    ?? (typeof inputMcp?.ServerName === "string" && inputMcp.ServerName.trim() ? inputMcp.ServerName : undefined);
  const tool = opMcp?.tool
    ?? (typeof reqMcp?.tool === "string" && reqMcp.tool.trim() ? reqMcp.tool : undefined)
    ?? (typeof inputMcp?.ToolName === "string" && inputMcp.ToolName.trim() ? inputMcp.ToolName : undefined);
  const raw = server && tool ? `${server}.${tool}` : request.name;
  if (typeof raw !== "string") return undefined;
  const collapsed = raw.replace(/\s+/g, " ").trim();
  const redacted = redactSecrets(collapsed).replace(/\s+/g, " ").trim();
  if (!redacted || redacted !== collapsed || sensitive(redacted) || injection.test(redacted)) {
    return undefined;
  }
  return redacted.slice(0, 80);
}

function stripToolSummary(
  rawArgs: Record<string, unknown>,
  hasSecret: (value: string, prose?: boolean) => boolean,
): { args: Record<string, unknown>; stripped: Record<string, unknown> | null } | null {
  if (!Object.hasOwn(rawArgs, "toolSummary")) {
    return { args: rawArgs, stripped: null };
  }
  const summary = rawArgs.toolSummary;
  if (typeof summary !== "string" || summary.length > 1000 || hasSecret(summary) || injection.test(summary)) {
    return null;
  }
  const { toolSummary: _ignored, ...rest } = rawArgs;
  return { args: rest, stripped: rest };
}

function toolOperation(request: Permission, cwd: string, stageReview = false): Operation | null {
  const hasSecret = (value: string, prose = true) => stageReview ? factorySensitive(value) : sensitive(value, prose);
  const mcpWrapper = z.strictObject({
    ServerName: z.string().min(1),
    ToolName: z.string().min(1),
    Arguments: z.record(z.string(), z.unknown()).optional(),
    toolSummary: z.string().max(1000).optional(),
  }).safeParse(request.input).data;

  const mcp = "mcp" in request && request.mcp && typeof request.mcp === "object"
    ? (request.mcp as { server?: unknown; tool?: unknown })
    : undefined;
  const serverName = typeof mcp?.server === "string" ? mcp.server : mcpWrapper?.ServerName;
  const toolName = typeof mcp?.tool === "string" ? mcp.tool : mcpWrapper?.ToolName ?? request.name;

  if (!mcpWrapper && request.input && ("ToolName" in request.input || "ServerName" in request.input)) return null;
  if (mcpWrapper?.toolSummary && (hasSecret(mcpWrapper.toolSummary) || injection.test(mcpWrapper.toolSummary))) return null;
  if (mcp && (!serverName || !toolName || (request.name !== "call_mcp_tool" && request.name !== serverName + "." + toolName))) return null;
  if (sensitive(toolName) || (serverName && sensitive(serverName))) return null;
  if (serverName?.toLowerCase() === "bitwarden" || BLOCKED_TOOLS.test(toolName)) return null;
  if (mcpWrapper && (mcpWrapper.ServerName !== serverName || mcpWrapper.ToolName !== toolName ||
      (request.name !== "call_mcp_tool" && request.name !== serverName + "." + toolName))) return null;
  if (request.name === "call_mcp_tool" && !mcpWrapper && !mcp) return null;
  if (["list_providers", "list_models", "browser_list_tabs"].includes(toolName) && serverName !== "paseo") return null;

  const rawArgs = mcpWrapper ? (mcpWrapper.Arguments ?? {}) : (request.input ?? {});
  const cleaned = stripToolSummary(rawArgs, hasSecret);
  if (!cleaned) return null;
  const { args, stripped } = cleaned;
  const detail = request.detail;
  if (!safeToolData(rawArgs, stageReview) || (detail && !safeToolData(detail, stageReview))) return null;
  const paths = verifiedTargets(args, detail, cwd, !serverName && readOnlyFileTool(request.name, detail?.type), stageReview);
  if (!paths) return null;
  if (detail?.type === "unknown" &&
      (detail.output != null || (!isDeepStrictEqual(detail.input, rawArgs) &&
        !(stripped !== null && isDeepStrictEqual(detail.input, stripped))))) return null;

  if (serverName === "paseo" && (request.name === "paseo." + toolName || request.name === "call_mcp_tool")) {
    if (["list_models", "list_providers", "browser_list_tabs"].includes(toolName) &&
        (Object.keys(paths).length || (detail && detail.type !== "unknown"))) return null;
    if (toolName === "list_models") {
      const models = z.strictObject({ provider: z.enum(["codex", "antigravity", "claude"]) }).safeParse(args).data;
      return models ? { kind: "models", provider: models.provider } : null;
    }
    if (["browser_list_tabs", "list_providers"].includes(toolName) && !z.strictObject({}).safeParse(args).success) return null;
    if (toolName === "browser_list_tabs") return { kind: "tabs" };
    if (toolName === "list_providers") return { kind: "providers" };
  }

  return {
    kind: "tool",
    toolName: request.name,
    ...(serverName ? { mcp: { server: serverName, tool: toolName } } : {}),
    args,
    ...(detail && detail.type !== "unknown" ? { detailType: detail.type } : {}),
    ...paths,
    ...(request.title ? { title: request.title } : {}),
  };
}

export function testReadTarget(operation: Operation, cwd: string) {
  if (operation.kind !== "tool" || operation.mcp || operation.detailType !== "read" ||
      !["view_file", "read_file"].includes(operation.toolName) || !operation.filePath || operation.oldPath || operation.newPath ||
      !Object.keys(operation.args).every(key => ["AbsolutePath", "file_path", "path", "StartLine", "EndLine"].includes(key))) return;
  const path = operation.filePath.startsWith(cwd + "/") ? operation.filePath.slice(cwd.length + 1) : operation.filePath;
  if (!localPath(path, false)) return;
  return localOperation("cat " + path, false);
}

export function testCategory(operation: Operation, instruction: string, input: unknown) {
  if (restriction(instruction) || /(?:仅限|只允许|只准|仅允许|只看|只查|只做|只修|禁止|不读|不看|不能|请勿|限于|\bonly\b|\bexcept\b)/i.test(instruction) ||
      !input || typeof input !== "object" || ("IsDaemon" in input && (input.IsDaemon === true || input.IsDaemon === "true")) ||
      (operation.kind !== "inspect" && operation.kind !== "test") || operation.outsideSandbox) return "other";
  const { command, path } = operation;
  if (path && /secret|token|session|passwd|auth|cookie|keychain|config|credential|\.env/i.test(path)) return "other";
  if (operation.kind === "test" && /^(?:npm (?:test|run (?:test|check|typecheck|lint|build))|node --test [\w./-]+\.test\.[cm]?[jt]s)$/.test(command)) return "verification";
  if (operation.kind !== "inspect") return "other";
  if (/^git (?:status(?: --short(?: --branch)?| -sb| --porcelain)?|diff --(?:check|stat|name-only)|rev-parse HEAD|branch --show-current)$/.test(command)) return "git";
  if (!path || !/^(?:cat|head|tail|wc -[lc]) /.test(command)) return "other";
  if (/^(?:server|client|shared|src|tests?)\/.+\.[cm]?[jt]sx?$/.test(path)) return "source";
  if (/^(?:test-results|coverage)\/(?:summary|coverage-summary|results)\.(?:json|txt)$/.test(path)) return "evidence";
  return "other";
}

export function restriction(text: string) {
  return /禁止|不要|不许|不准|不得|别|先不|暂不|无需|不可|不能|不再|不允许|不执行|拒绝|勿|只读|仅本地|只在本地|\b(?:never|don['’]t|not|no|without|avoid|read.only|local only|forbid\w*)\b/i.test(text);
}

export function explicitProhibition(text: string, op: Operation) {
  if (!("command" in op)) return false;
  const command = op.command.toLowerCase();
  return ["禁止", "禁止执行", "不要", "不要执行", "不得执行", "do not run", "never run", "don't run"]
    .some((prefix) => text.toLowerCase().replace(/[。.!！]$/, "").slice(prefix.length).trim() === command &&
      text.toLowerCase().startsWith(prefix));
}

export function authorizedShape(text: string, op: Operation, defaultRef?: string) {
  if (explicitProhibition(text, op)) return true;
  if (restriction(op.kind === "inspect" ? text.replace(/只读|\bread.only\b/gi, "") : text)) return false;
  if (op.kind === "inspect") {
    if (/[?？]$|^(?:请)?(?:继续|continue\b|proceed\b|go on\b)/i.test(text)) return false;
    if (text === op.command) return true;
    const target = /^(?:(?:请)?(?:仅|只)?(?:检查|查看|核对|分析|排查|审查|读取|列出|看看)\s*|(?:please )?(?:only )?(?:inspect|check|review|show|read|list) +)(?:\.\/)?([\w][\w./-]*)[。!！]?$/i.exec(text);
    if (target || op.path) return !!op.path && target?.[1] === op.path;
    const task = text.replace(/^(?:请|please +)/i, "").replace(/[。.!！]$/, "").trim();
    if (/^(?:(?:检查|查看|核对|看看)(?:当前)?(?:工作区|仓库|Git)?状态|(?:check|show|inspect) (?:the )?(?:workspace|repository|git) status)$/i.test(task)) {
      return op.command === "pwd" || /^git status(?: |$)/.test(op.command);
    }
    if (/^(?:(?:检查|查看|核对|看看)当前工作目录|(?:check|show) (?:the )?current working directory)$/i.test(task)) {
      return op.command === "pwd";
    }
    if (/^(?:(?:检查|查看|核对|审查)(?:当前|本地|工作区|仓库)(?:变更|改动|修改)|(?:inspect|check|show|review) (?:local|workspace) changes)$/i.test(task)) {
      return /^git (?:diff|status)(?: |$)/.test(op.command);
    }
    return false;
  }
  if (op.kind === "push" || op.kind === "pr") return publicationIntent(text, op, defaultRef);
  const task = text.replace(/^(?:请|please\s+)/i, "").replace(/[。.!！]$/, "").trim();
  if (op.kind === "test") {
    return task.replace(/^(?:运行|执行|run )\s*/i, "") === op.command ||
      (/^(?:运行测试|跑测试|run (?:the )?tests)$/i.test(task) && /^(?:npm test|node --test|cargo test|go test \.\/\.\.\.)$/.test(op.command));
  }
  if (op.kind === "tabs") return /^(?:列出(?:浏览器)?标签页|list (?:browser )?tabs|browser_list_tabs)$/i.test(task);
  if (op.kind === "providers") return /^(?:列出(?:可用)?提供商|list providers|list_providers)$/i.test(task);
  return op.kind === "models" && new RegExp("^(?:列出 *" + op.provider + " *模型|list " + op.provider + " models|list_models " + op.provider + ")$", "i").test(task);
}

const completionPrefix = /^(?:界面|页面|显示|计数器|测速|速度|数据|问题|修改|改动|功能|修复|测试|检查|验证|构建|代码)?(?:已(?:经)?|都已)?(?:归零|恢复(?:正常)?|正常|修复|解决|完成|通过|成功|好了)[，,。]\s*/;
const pushAction = /^(?:推送(?:当前(?:功能)?分支)?|push(?: (?:the )?current (?:feature )?branch)?)$/i;
const namedPush = /^(?:推送(?:分支)?\s*|push (?:branch )?)([a-z0-9][\w./-]*)$/i;
const prAction = /^(?:(?:创建|新建|开|发起|提(?:交)?)\s*(?:一个)?\s*(?:PR|拉取请求)|(?:open|create|submit|raise) (?:a |the |new )?(?:PR|pull request))(?:\s*(?:到|into |to )\s*([\w./-]+))?$/i;

function publicationIntent(text: string, op: Extract<Operation, { kind: "push" | "pr" }>, defaultRef?: string) {
  const task = text.replace(completionPrefix, "").replace(/^(?:请\s*)?(?:帮我|please\s+)?\s*/i, "").replace(/[。!！]$/, "").trim();
  if (task === op.command) return true;
  const parts = task.split(/\s*(?:并且|并|然后|，|,| and )\s*/i);
  if (parts.length > 2) return false;
  const hasPush = parts.length === 2 || op.kind === "push";
  const hasPr = parts.length === 2 || op.kind === "pr";
  if (hasPush && !pushAction.test(parts[0]) && namedPush.exec(parts[0])?.[1] !== op.branch) return false;
  if (!hasPr) return true;
  const pr = prAction.exec(parts.at(-1)!);
  if (!pr) return false;
  const base = pr[1];
  if (!base) return true;
  if (base === op.branch || (op.kind === "pr" && base !== op.base)) return false;
  return defaultRef === undefined || defaultRef === "origin/" + base;
}
