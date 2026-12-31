import { EMPTY_TEST_EVIDENCE, UNKNOWN_TEST_EVIDENCE, getCheckIssue } from "../../shared/factory-evidence";
import { redactSecrets } from "../next-prompt/predictor";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdtemp, readdir, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  FactoryCheckRunSchema,
  FactoryDiffSchema,
  FactoryDockerEnvSchema,
  FactoryDockerProbeResultSchema,
  FactoryPreviewSchema,
  FactoryPreviewEnvSchema,
  FactoryRemoteSettingsSchema,
  resolveDockerEnvByRole,
  type FactoryCheckKind,
  type FactoryCheckRun,
  type FactoryDiff,
  type FactoryDiffFile,
  type FactoryDockerEnv,
  type FactoryDockerProbeResult,
  type FactoryPreview,
  type FactoryPreviewEnv,
  type FactoryRemoteSettings,
  type FactorySettings,
} from "../../shared/factory";
import {
  LocalPreviewRuntime,
  parseStructuredTestOutput,
  type LocalReportServer,
  type LocalReportServerDeps,
} from "./local-preview";
import {
  loadFactoryProjectConfig,
  type ResolvedPreviewPlan,
} from "./preview-config";
import {
  defaultDnsLookup,
  defaultRemoteExec,
  normalizeDockerNetworkName,
  parseRemoteDockerTarget,
  parseSshConfigHostname,
  probeWildcardDomain,
  RemoteDockerRuntime,
  RemoteLeaseError,
  type DnsLookupFn,
  type RemoteExecFn,
} from "./remote-docker";

const execFileAsync = promisify(execFile);

const DEFAULT_CHECK_TIMEOUT_MS = 180_000;

export function checkBudget(command: string, kind: FactoryCheckRun["kind"], explicit?: number) {
  if (explicit !== undefined) return { total: Math.max(500, explicit), idle: undefined };
  const race = /^go test\b.*\s-race(?:\s|$)/.test(command);
  const test = race || kind === "test" || /^(?:go test|npm (?:test|run check)|pytest|cargo test)\b/.test(command);
  if (test || kind === "build") {
    return { total: (race ? 30 : test ? 20 : 15) * 60_000, idle: (race ? 10 : 5) * 60_000 };
  }
  return { total: DEFAULT_CHECK_TIMEOUT_MS, idle: undefined };
}
const DEFAULT_MAX_PATCH_BYTES = 64 * 1024;
const MAX_CAPTURE_BYTES = 256 * 1024;
const MAX_UNTRACKED_PREVIEW_BYTES = 64 * 1024;
const MAX_COMMAND_LENGTH = 2000;
const MAX_CHAINED_SEGMENTS = 6;

const PREVIEW_UNAVAILABLE_NOTE = "本项目未配置预览服务，已使用本地构建与测试证据";

const DEFAULT_SYNC_EXCLUDES = [
  "node_modules",
  ".git",
  ".venv",
  "venv",
  "target",
  ".next",
  ".nuxt",
  "dist",
  "build",
  ".turbo",
  "__pycache__",
];

const BLOCKED_ENV_NAME = /^(?:PATH|HOME|SHELL|CDPATH|ENV|BASH_ENV|SHELLOPTS|PS4|NODE_OPTIONS|NODE_EXTRA_CA_CERTS|PYTHONPATH|PYTHONSTARTUP|RUBYOPT|PERL5OPT|PERL5LIB|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|LD_.*|DYLD_.*|GIT_.*|GH_.*|SSH_.*|NPM_CONFIG_.*|npm_config_.*|.*_PROXY)$/;

const HARD_BLOCKED_BINARIES = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "csh",
  "tcsh",
  "ksh",
  "eval",
  "exec",
  "source",
  ".",
  "sudo",
  "su",
  "doas",
  "rm",
  "rmdir",
  "unlink",
  "shred",
  "dd",
  "mkfs",
  "fdisk",
  "diskutil",
  "curl",
  "wget",
  "nc",
  "ncat",
  "netcat",
  "telnet",
  "ftp",
  "ssh",
  "scp",
  "sftp",
  "rsync",
  "chmod",
  "chown",
  "chgrp",
  "kill",
  "pkill",
  "killall",
  "shutdown",
  "reboot",
  "halt",
  "launchctl",
  "systemctl",
  "service",
  "osascript",
  "crontab",
  "at",
  "tee",
  "env",
  "xargs",
  "find",
]);

const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const BLOCKED_PM_ACTIONS = new Set([
  "publish",
  "unpublish",
  "deploy",
  "login",
  "logout",
  "adduser",
  "config",
  "set",
  "link",
  "pack",
  "install",
  "i",
  "ci",
  "add",
  "remove",
  "rm",
  "uninstall",
  "update",
  "upgrade",
  "dlx",
  "exec",
  "x",
  "create",
  "init",
  "star",
  "owner",
  "access",
  "token",
]);
const BLOCKED_SCRIPT_NAMES = /^(?:publish|unpublish|prepublish|postpublish|prepublishOnly|deploy|release)$/i;
const SAFE_SCRIPT_NAME = /^[a-zA-Z0-9:._-]+$/;
const SAFE_DIRECT_PM_SCRIPTS = new Set([
  "test",
  "typecheck",
  "check",
  "lint",
  "build",
  "vitest",
  "jest",
  "tsc",
  "eslint",
  "biome",
  "playwright",
]);
const ALLOWED_NPX_TOOLS = new Set([
  "tsc",
  "vitest",
  "jest",
  "playwright",
  "eslint",
  "biome",
  "prettier",
  "oxlint",
  "svelte-check",
  "vue-tsc",
  "astro",
  "next",
  "tsx",
]);
const ALLOWED_DIRECT_RUNNERS = new Set([
  "tsc",
  "vitest",
  "jest",
  "pytest",
  "eslint",
  "biome",
  "oxlint",
  "ruff",
  "mypy",
  "flake8",
]);
const ALLOWED_LOCAL_BIN_TOOLS = new Set([
  "tsc",
  "vitest",
  "jest",
  "eslint",
  "biome",
  "oxlint",
  "playwright",
  "prettier",
  "svelte-check",
  "vue-tsc",
]);
const BLOCKED_GIT_SUBCOMMANDS = new Set([
  "push",
  "reset",
  "clean",
  "checkout",
  "switch",
  "commit",
  "merge",
  "rebase",
  "cherry-pick",
  "config",
  "remote",
  "gc",
  "filter-branch",
  "filter-repo",
  "stash",
  "branch",
  "tag",
  "worktree",
  "apply",
  "am",
  "pull",
  "fetch",
]);

export type HostCommandSegment = {
  env: Record<string, string>;
  file: string;
  args: string[];
};

export type CommandValidationResult =
  | {
      ok: true;
      normalized: string;
      kind: FactoryCheckKind;
      segments: HostCommandSegment[];
      matchedDeclared: boolean;
    }
  | {
      ok: false;
      reason: string;
    };

export type ParsedCheckCounts = {
  passed?: number;
  failed?: number;
  skipped?: number;
  summary: string;
};

export type HostCheckReportWriter = Pick<LocalReportServer, "writeTextReport">;

export type HostCheckOptions = {
  runId: string;
  cwd: string;
  command?: string;
  kind?: FactoryCheckKind;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  signal?: AbortSignal;
  previewUrl?: string | null;
  declaredCommands?: readonly string[];
  reports?: HostCheckReportWriter;
  repoId?: string | null;
  repoName?: string | null;
  now?: () => string;
};

export type HybridPreviewOptions = {
  runId: string;
  leaseKey?: string;
  previousPreviewMayHoldLease?: boolean;
  cwd: string;
  settings: FactorySettings;
  previewEnvId?: string | null;
  previewEnv?: FactoryDockerEnv | null;
  extraEnv?: Readonly<Record<string, string>>;
  networkAlias?: string;
  signal?: AbortSignal;
};

export type DeployStagingOptions = {
  runId: string;
  leaseKey?: string;
  cwd: string;
  stagingEnv: FactoryDockerEnv;
  extraEnv?: Readonly<Record<string, string>>;
  networkAlias?: string;
};

export type WorktreeDiffOptions = {
  cwd: string;
  baseSha?: string | null;
  strictBaseSha?: boolean;
  maxPatchBytes?: number;
  maxBufferBytes?: number;
  timeoutMs?: number;
};

export type WorktreeFingerprintOptions = {
  cwd: string;
  maxBufferBytes?: number;
  timeoutMs?: number;
};

export type HostChecksFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export type HostChecksManagerDeps = {
  now?: () => string;
  reportsRoot?: string;
  fetch?: HostChecksFetch | null;
  execFile?: RemoteExecFn;
  lookup?: DnsLookupFn;
  defaultTimeoutMs?: number;
  createReportServer?: LocalReportServerDeps["createServer"];
};

export function resolveRemotePreviewFetch(
  deps: Pick<HostChecksManagerDeps, "fetch" | "execFile">,
): HostChecksFetch | undefined {
  if (deps.fetch === null) return undefined;
  if (deps.fetch !== undefined) return deps.fetch;
  if (deps.execFile !== undefined) return undefined;
  return typeof globalThis.fetch === "function"
    ? (globalThis.fetch as unknown as HostChecksFetch)
    : undefined;
}

function previewBinding(runId: string, key: string, env: FactoryDockerEnv, compose: string, marker: string) {
  return createHash("sha256").update(JSON.stringify([runId, key, env.id, env.sshHost, env.baseDir, compose, marker])).digest("hex");
}

type RemoteLeaseRecord = {
  marker?: string;
  env: FactoryPreviewEnv;
  settings: FactoryRemoteSettings;
};

export class HostCheckRejectedError extends Error {
  readonly command: string;
  readonly reason: string;

  constructor(command: string, reason: string) {
    super(`命令未通过安全白名单校验（${reason}）：${command}`);
    this.name = "HostCheckRejectedError";
    this.command = command;
    this.reason = reason;
  }
}

function stripAnsi(input: string): string {
  return input
    .replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)/g, "")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
}

export function normalizeWhitespace(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}

function splitAndTokenizeCommand(raw: string): { ok: true; segments: string[][] } | { ok: false; reason: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "命令不能为空" };
  if (trimmed.length > MAX_COMMAND_LENGTH) return { ok: false, reason: "命令长度超过限制" };
  if (/[\0\r\n]/.test(trimmed)) return { ok: false, reason: "命令禁止包含换行或控制字符" };
  if (trimmed.includes("`") || trimmed.includes("$(")) {
    return { ok: false, reason: "禁止使用命令替换" };
  }

  const segments: string[][] = [];
  let tokens: string[] = [];
  let current = "";
  let started = false;
  let quote: "" | "'" | '"' = "";

  const pushToken = () => {
    if (!started) return;
    tokens.push(current);
    current = "";
    started = false;
  };

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    const next = trimmed[i + 1];

    if (quote === "'") {
      if (ch === "'") {
        quote = "";
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "`") {
      return { ok: false, reason: "禁止使用反引号命令替换" };
    }
    if (ch === "$" && next && /[({A-Za-z_0-9@*#?!]/.test(next)) {
      return { ok: false, reason: "禁止使用命令替换或变量展开" };
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = "";
        continue;
      }
      if (ch === "\\") {
        if (!next) return { ok: false, reason: "命令结尾存在未完成转义" };
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i++;
          continue;
        }
      }
      current += ch;
      continue;
    }

    if (ch === "\\") {
      if (!next) return { ok: false, reason: "命令结尾存在未完成转义" };
      started = true;
      current += next;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === ";") {
      return { ok: false, reason: "禁止使用分号串联任意命令" };
    }
    if (ch === "|") {
      return { ok: false, reason: "禁止使用管道或 || 链式执行" };
    }
    if (ch === ">" || ch === "<") {
      return { ok: false, reason: "禁止使用重定向或进程替换" };
    }
    if (ch === "(" || ch === ")") {
      return { ok: false, reason: "禁止使用子 Shell" };
    }
    if (ch === "&") {
      if (next !== "&" || trimmed[i + 2] === "&") {
        return { ok: false, reason: "禁止使用后台执行符 &" };
      }
      pushToken();
      if (tokens.length === 0) {
        return { ok: false, reason: "命令存在空的 && 片段" };
      }
      segments.push(tokens);
      if (segments.length >= MAX_CHAINED_SEGMENTS) {
        return { ok: false, reason: "串联命令段数超过上限" };
      }
      tokens = [];
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }
    started = true;
    current += ch;
  }

  if (quote) {
    return { ok: false, reason: "命令存在未闭合的引号" };
  }
  pushToken();
  if (tokens.length === 0) {
    return { ok: false, reason: "命令存在空的 && 片段" };
  }
  segments.push(tokens);
  return { ok: true, segments };
}

function parseSegmentTokens(tokens: readonly string[]): { ok: true; segment: HostCommandSegment } | { ok: false; reason: string } {
  const env: Record<string, string> = {};
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    const eqIndex = token.indexOf("=");
    if (eqIndex > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(token.slice(0, eqIndex))) {
      const envName = token.slice(0, eqIndex);
      if (BLOCKED_ENV_NAME.test(envName)) {
        return { ok: false, reason: `禁止覆盖敏感环境变量 ${envName}` };
      }
      env[envName] = token.slice(eqIndex + 1);
      index++;
      continue;
    }
    break;
  }

  const remaining = tokens.slice(index);
  if (remaining.length === 0) {
    return { ok: false, reason: "缺少可执行命令" };
  }
  const [file, ...args] = remaining;
  return {
    ok: true,
    segment: { env, file: file!, args },
  };
}

function baseCommandName(file: string): string {
  const parts = file.split("/");
  return parts[parts.length - 1] ?? file;
}

function checkHardSafety(file: string, args: readonly string[]): string | null {
  if (file.includes("..")) {
    return "命令路径禁止包含 ..";
  }
  const bin = baseCommandName(file);
  if (HARD_BLOCKED_BINARIES.has(bin)) {
    return `禁止执行危险命令 ${bin}`;
  }
  if (bin === "git") {
    const sub = args.find(arg => !arg.startsWith("-")) ?? "";
    if (BLOCKED_GIT_SUBCOMMANDS.has(sub)) {
      return `禁止执行变更型 git 子命令 ${sub}`;
    }
  }
  if (PACKAGE_MANAGERS.has(bin)) {
    if (args.some(arg => arg === "publish" || arg === "unpublish" || arg === "deploy")) {
      return `禁止执行发布型 ${bin} 命令`;
    }
  }
  if (bin === "cargo" && args[0] === "publish") {
    return "禁止执行 cargo publish";
  }
  if (bin === "docker" && (args[0] === "push" || args[0] === "rm" || args[0] === "rmi" || args[0] === "system")) {
    return `禁止执行危险 docker 子命令 ${args[0]}`;
  }
  return null;
}

function isAllowedPackageManager(bin: string, args: readonly string[]): string | null {
  if (args.length === 0) return `${bin} 缺少子命令`;
  if (args.some(arg => arg === "--script-shell" || arg.startsWith("--script-shell="))) {
    return `${bin} 禁止覆盖 script-shell`;
  }
  const separatorIdx = args.indexOf("--");
  const headArgs = separatorIdx >= 0 ? args.slice(0, separatorIdx) : args;
  if (headArgs.some(arg => /^(?:--(?:prefix|cwd|dir|workspace)|-[C])$/.test(arg) || /^--(?:prefix|cwd|dir)=/.test(arg))) {
    return `${bin} 包含不允许的目录参数`;
  }
  const positional = headArgs.filter(arg => !arg.startsWith("-"));
  const first = positional[0];
  if (!first) return `${bin} 缺少可执行动作`;
  if (BLOCKED_PM_ACTIONS.has(first)) {
    return `禁止执行 ${bin} ${first}`;
  }
  if (first === "run" || first === "run-script") {
    const scriptName = positional[1];
    if (!scriptName || !SAFE_SCRIPT_NAME.test(scriptName)) {
      return `${bin} run 缺少合法脚本名`;
    }
    if (BLOCKED_SCRIPT_NAMES.test(scriptName)) {
      return `禁止执行发布型脚本 ${scriptName}`;
    }
    return null;
  }
  if (first === "test" || first === "t") {
    return null;
  }
  if (bin !== "npm" && SAFE_DIRECT_PM_SCRIPTS.has(first)) {
    return null;
  }
  return `${bin} ${first} 不在验证白名单内`;
}

function isAllowedNpx(args: readonly string[]): string | null {
  let index = 0;
  while (index < args.length && args[index]!.startsWith("-")) {
    const flag = args[index]!;
    if (flag === "--no-install" || flag === "--no" || flag === "-q" || flag === "--quiet") {
      index++;
      continue;
    }
    return `npx 参数 ${flag} 不在允许列表内`;
  }
  const tool = args[index];
  if (!tool) return "npx 缺少目标工具名";
  const rest = args.slice(index + 1);
  if (!ALLOWED_NPX_TOOLS.has(tool)) {
    return `npx ${tool} 不在允许的验证工具白名单内`;
  }
  if (tool === "playwright" && rest[0] !== "test") {
    return "npx playwright 仅允许 test 子命令";
  }
  if (tool === "prettier" && !rest.includes("--check") && !rest.includes("-c")) {
    return "npx prettier 仅允许 --check 模式";
  }
  if (tool === "astro" && rest[0] !== "check") {
    return "npx astro 仅允许 check 子命令";
  }
  if (tool === "next" && rest[0] !== "lint" && rest[0] !== "typegen") {
    return "npx next 仅允许 lint 或 typegen 子命令";
  }
  if (tool === "tsx" && !rest.includes("--test")) {
    return "npx tsx 仅允许 --test 模式";
  }
  return null;
}

function isAllowedNode(args: readonly string[]): string | null {
  if (args.some(arg => /^(?:-e|-p|-r|--eval|--print|--require|--import|--loader)(?:=|$)/.test(arg))) {
    return "node 禁止使用 eval/print/require/import/loader 参数";
  }
  const hasTest = args.some(arg => arg === "--test" || arg.startsWith("--test="));
  const hasCheck = args.includes("--check") || args.includes("-c");
  if (!hasTest && !hasCheck) {
    return "node 仅允许 --test 或 --check 验证模式";
  }
  return null;
}

function isAllowedGit(args: readonly string[]): string | null {
  if (args.some(arg => /^(?:-c|-C|--exec-path|--git-dir|--work-tree|--output|-o)(?:=|$)/.test(arg))) {
    return "git 禁止使用危险全局参数或输出重定向";
  }
  const sub = args[0];
  if (sub === "diff") {
    const rest = args.slice(1);
    const hasSafeMode = rest.includes("--check") || rest.includes("--stat") || rest.includes("--numstat") || rest.includes("--name-only") || rest.includes("--name-status");
    if (!hasSafeMode) return "git diff 仅允许 --check / --stat / --numstat / --name-only / --name-status";
    return null;
  }
  if (sub === "status") {
    return null;
  }
  return `git ${sub ?? ""} 不在允许的只读验证子命令内`;
}

const ALLOWED_PYTHON_MODULES = new Set(["pytest", "unittest", "mypy", "ruff", "py_compile"]);
const SAFE_PYTHON_PREFIX_FLAG = /^-[BusEIq]+$/;

function isAllowedPythonArgs(args: readonly string[], allowedModules: ReadonlySet<string>): boolean {
  let index = 0;
  while (index < args.length && SAFE_PYTHON_PREFIX_FLAG.test(args[index]!)) {
    index++;
  }
  return args[index] === "-m" && allowedModules.has(args[index + 1] ?? "");
}

function isAllowedSegment(file: string, args: readonly string[]): string | null {
  const safetyErr = checkHardSafety(file, args);
  if (safetyErr) return safetyErr;

  if (file.includes("/")) {
    const localBinMatch = /^\.\/node_modules\/\.bin\/([a-zA-Z0-9._-]+)$/.exec(file);
    if (!localBinMatch || !ALLOWED_LOCAL_BIN_TOOLS.has(localBinMatch[1]!)) {
      return `不允许通过路径执行 ${file}`;
    }
    const localTool = localBinMatch[1]!;
    if (localTool === "playwright" && args[0] !== "test") {
      return "playwright 仅允许 test 子命令";
    }
    if (localTool === "prettier" && !args.includes("--check") && !args.includes("-c")) {
      return "prettier 仅允许 --check 模式";
    }
    return null;
  }

  if (PACKAGE_MANAGERS.has(file)) {
    return isAllowedPackageManager(file, args);
  }
  if (file === "npx") {
    return isAllowedNpx(args);
  }
  if (file === "node") {
    return isAllowedNode(args);
  }
  if (ALLOWED_DIRECT_RUNNERS.has(file)) {
    return null;
  }
  if (file === "python" || file === "python3") {
    if (!isAllowedPythonArgs(args, ALLOWED_PYTHON_MODULES)) {
      return `${file} 仅允许 -m pytest / unittest / mypy / ruff / py_compile（可前置 -B/-u/-s/-E/-I/-q）`;
    }
    return null;
  }
  if (file === "uv") {
    if (args[0] !== "run") return "uv 仅允许 uv run 验证命令";
    const target = args[1];
    if (target === "pytest" || target === "mypy" || target === "ruff") return null;
    if ((target === "python" || target === "python3") && isAllowedPythonArgs(args.slice(2), ALLOWED_PYTHON_MODULES)) {
      return null;
    }
    return `uv run ${target ?? ""} 不在允许列表内`;
  }
  if (file === "go") {
    if (!["test", "vet", "build"].includes(args[0] ?? "")) {
      return "go 仅允许 test / vet / build 子命令";
    }
    if (args.some(arg => /^(?:-exec|-toolexec)(?:=|$)/.test(arg))) {
      return "go 禁止使用 -exec 或 -toolexec 参数";
    }
    return null;
  }
  if (file === "cargo") {
    const sub = args[0];
    if (["test", "check", "clippy", "build"].includes(sub ?? "")) return null;
    if (sub === "fmt" && args.includes("--check")) return null;
    return "cargo 仅允许 test / check / clippy / build / fmt --check";
  }
  if (file === "swift") {
    if (args[0] === "test" || args[0] === "build") return null;
    return "swift 仅允许 test 或 build 子命令";
  }
  if (file === "git") {
    return isAllowedGit(args);
  }
  return `命令 ${file} 不在宿主验证白名单内`;
}

const TEST_BINARIES = new Set(["vitest", "jest", "pytest", "playwright", "unittest", "rspec", "mocha", "ava"]);
const CHECK_ONLY_BINARIES = new Set([
  "git",
  "tsc",
  "eslint",
  "biome",
  "prettier",
  "oxlint",
  "svelte-check",
  "vue-tsc",
  "ruff",
  "mypy",
  "pyright",
  "flake8",
  "shellcheck",
]);

function normalizeBinaryName(file: string): string {
  const base = file.split("/").at(-1) ?? file;
  return base.toLowerCase();
}

function classifyScriptName(scriptName: string): FactoryCheckKind {
  const lower = scriptName.toLowerCase();
  if (/(?:^|[:._-])(?:vitest|jest|pytest|playwright|unittest|rspec|test|tests|e2e|spec)(?:$|[:._-])/.test(lower)) {
    return "test";
  }
  if (/(?:^|[:._-])build(?:$|[:._-])/.test(lower)) {
    return "build";
  }
  return "check";
}

function inferSegmentCheckKind(seg: HostCommandSegment): FactoryCheckKind {
  const bin = normalizeBinaryName(seg.file);
  const args = seg.args;
  if (CHECK_ONLY_BINARIES.has(bin)) return "check";
  if (TEST_BINARIES.has(bin)) return "test";
  if (bin === "node") {
    return args.some((arg) => arg === "--test" || arg.startsWith("--test=")) ? "test" : "check";
  }
  if (bin === "tsx") {
    return args.includes("--test") ? "test" : "check";
  }
  if (bin === "npx" || bin === "bunx") {
    let idx = 0;
    while (idx < args.length && args[idx]!.startsWith("-")) idx++;
    const tool = args[idx];
    if (!tool) return "check";
    return inferSegmentCheckKind({ env: {}, file: tool, args: args.slice(idx + 1) });
  }
  if (PACKAGE_MANAGERS.has(bin)) {
    const sep = args.indexOf("--");
    const head = sep >= 0 ? args.slice(0, sep) : args;
    const positional = head.filter((arg) => !arg.startsWith("-"));
    const first = positional[0]?.toLowerCase();
    if (!first) return "check";
    if (first === "test" || first === "t" || TEST_BINARIES.has(first)) return "test";
    if (first === "build") return "build";
    if (first === "exec" || first === "x") {
      const toolIdx = args.findIndex((arg, index) => index > args.indexOf(positional[0]!) && !arg.startsWith("-"));
      if (toolIdx < 0) return "check";
      return inferSegmentCheckKind({ env: {}, file: args[toolIdx]!, args: args.slice(toolIdx + 1) });
    }
    if (first === "run" || first === "run-script") {
      const script = positional[1];
      return script ? classifyScriptName(script) : "check";
    }
    return classifyScriptName(first);
  }
  if (bin === "python" || bin === "python3") {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg === "-m") {
        const mod = args[i + 1]?.toLowerCase();
        return mod === "pytest" || mod === "unittest" ? "test" : "check";
      }
      if ((arg === "-W" || arg === "-X") && i + 1 < args.length) {
        i++;
        continue;
      }
      if (!arg.startsWith("-")) break;
    }
    return "check";
  }
  if (bin === "uv") {
    if (args[0] === "run") {
      let idx = 1;
      while (idx < args.length) {
        const arg = args[idx]!;
        if (arg === "--") {
          idx++;
          break;
        }
        if ((arg === "--extra" || arg === "--with" || arg === "--python" || arg === "--group" || arg === "--directory" || arg === "--project" || arg === "-p") && idx + 1 < args.length) {
          idx += 2;
          continue;
        }
        if (arg.startsWith("-")) {
          idx++;
          continue;
        }
        break;
      }
      const target = args[idx];
      if (target) {
        return inferSegmentCheckKind({ env: {}, file: target, args: args.slice(idx + 1) });
      }
    }
    return "check";
  }
  if (bin === "go" || bin === "cargo" || bin === "swift" || bin === "dotnet") {
    const sub = args.find((arg) => !arg.startsWith("-"))?.toLowerCase();
    if (sub === "test") return "test";
    if (sub === "build") return "build";
    return "check";
  }
  const sub = args.find((arg) => !arg.startsWith("-"))?.toLowerCase();
  if (sub) return classifyScriptName(sub);
  return "check";
}

export function inferCheckKind(commandOrSegments: string | readonly HostCommandSegment[]): FactoryCheckKind {
  let segments: readonly HostCommandSegment[];
  if (typeof commandOrSegments === "string") {
    const tokenized = splitAndTokenizeCommand(commandOrSegments);
    if (!tokenized.ok) return "check";
    const parsed: HostCommandSegment[] = [];
    for (const tokens of tokenized.segments) {
      const segment = parseSegmentTokens(tokens);
      if (!segment.ok) return "check";
      parsed.push(segment.segment);
    }
    segments = parsed;
  } else {
    segments = commandOrSegments;
  }
  let hasBuild = false;
  for (const seg of segments) {
    const kind = inferSegmentCheckKind(seg);
    if (kind === "test") return "test";
    if (kind === "build") hasBuild = true;
  }
  return hasBuild ? "build" : "check";
}

export function validateHostCheckCommand(
  rawCommand: string,
  declaredCommands: readonly string[] = [],
): CommandValidationResult {
  const tokenized = splitAndTokenizeCommand(rawCommand);
  if (!tokenized.ok) return tokenized;

  const parsedSegments: HostCommandSegment[] = [];
  for (const tokens of tokenized.segments) {
    const parsed = parseSegmentTokens(tokens);
    if (!parsed.ok) return parsed;
    parsedSegments.push(parsed.segment);
  }

  const normalized = normalizeWhitespace(rawCommand);
  const declaredSet = new Set(
    declaredCommands.map(normalizeWhitespace).filter(Boolean),
  );
  const matchedDeclared = declaredSet.has(normalized);

  for (const seg of parsedSegments) {
    if (matchedDeclared) {
      const safetyErr = checkHardSafety(seg.file, seg.args);
      if (safetyErr) return { ok: false, reason: safetyErr };
    } else {
      const allowErr = isAllowedSegment(seg.file, seg.args);
      if (allowErr) return { ok: false, reason: allowErr };
    }
  }

  return {
    ok: true,
    normalized,
    kind: inferCheckKind(parsedSegments),
    segments: parsedSegments,
    matchedDeclared,
  };
}

export async function resolveDeclaredProjectCommands(
  cwd: string,
): Promise<{ defaultCommand: string | null; declaredCommands: string[] }> {
  let plan: ResolvedPreviewPlan;
  try {
    plan = await loadFactoryProjectConfig(cwd, "auto", "local");
  } catch {
    return { defaultCommand: null, declaredCommands: [] };
  }
  const declared: string[] = [];
  if (plan.source === "config") {
    const candidates = [
      plan.config.verify?.fastCommand,
      plan.config.verify?.e2eCommand,
      plan.config.verify?.visualCommand,
      plan.config.preview?.buildCommand,
    ];
    for (const item of candidates) {
      if (item && item.trim()) declared.push(item.trim());
    }
  }
  const defaultCommand =
    plan.config.verify?.fastCommand?.trim() ||
    plan.config.preview?.buildCommand?.trim() ||
    null;
  return { defaultCommand, declaredCommands: declared };
}

function extractInlineCounts(line: string): { passed: number; failed: number; skipped: number } | null {
  const passedMatch = /(\d+)\s+passed\b/i.exec(line);
  const failedMatch = /(\d+)\s+failed\b/i.exec(line);
  const skippedMatch = /(\d+)\s+(?:skipped|ignored|todo|pending)\b/i.exec(line);
  if (!passedMatch && !failedMatch && !skippedMatch) return null;
  return {
    passed: passedMatch ? Number(passedMatch[1]) : 0,
    failed: failedMatch ? Number(failedMatch[1]) : 0,
    skipped: skippedMatch ? Number(skippedMatch[1]) : 0,
  };
}

function summarizeCheckFailure(lines: readonly string[]): string[] {
  const lastLine = lines.at(-1);
  if (lastLine && /^(?:命令执行超时|命令已取消|进程因信号)/.test(lastLine)) return [lastLine];
  const nodeDetails = lines.findIndex(line => /^✖ failing tests:$/.test(line));
  const candidates = nodeDetails < 0 ? lines : lines.slice(nodeDetails + 1);
  const failure = candidates.findIndex(line =>
    /^(?:✖\s|not ok\s+\d+\s+-\s|●\s|FAIL(?:ED)?\s+\S|--- FAIL:|test .+ \.\.\. FAILED$)/.test(line));
  const location = candidates.find(line => /^(?:test at |location:\s|\S+\(\d+,\d+\): error TS)/.test(line));
  const failureLines = failure < 0 ? candidates : candidates.slice(failure + 1, failure + 16);
  const assertionIndex = failureLines.findIndex(line => {
    if (/^(?:AssertionError\b|assertion .+ failed|error:\s*\S|Error(?:\b|\s*\[)|E\s+(?:assert|\w+Error\b)|expect\()/i.test(line)) return true;
    const sourceLocation = /^\S+:\d+(?::\d+)?:[ \t]+/.exec(line);
    return sourceLocation !== null && /want|got|error/i.test(line.slice(sourceLocation[0].length));
  });
  const assertion = /^error: [|>][-+]?$/.test(failureLines[assertionIndex] ?? "")
    ? failureLines[assertionIndex + 1]
    : failureLines[assertionIndex];
  const comparison = failureLines.find(line => /^.+\s(?:!==|===|!=|==)\s.+$/.test(line))
    ?? failureLines.find(line => /^operator:/.test(line));
  const diagnostics = [candidates[failure], location, assertion, comparison].filter(
    (line): line is string => Boolean(line),
  );
  return diagnostics.length > 0 ? [...new Set(diagnostics)] : lines.slice(-1);
}

function sanitizeCheckSummary(output: string, cwd?: string): string {
  return redactSecrets(output).split(/(\bhttps?:\/\/[^\s"'()<>|]+)/gi).map((part, index) => {
    if (index % 2 === 1) return part;
    const relative = cwd ? part.replaceAll(`file://${cwd}/`, "").replaceAll(`${cwd}/`, "") : part;
    return relative.replace(
      /(^|[\s("'=:\[])(?:file:\/\/)?(?:[A-Za-z]:[\\/]|\/)(?!\/)[^\s"'()<>|\]]+/gm,
      (path, prefix: string) => {
        const basename = path.split(/[\\/]/).at(-1);
        const location = basename && /^.+:\d+(?::\d+)?$/.test(basename) ? basename : null;
        return prefix + (location ?? "[PATH]");
      },
    );
  }).join("");
}

function clipCheckSummary(value: string, limit: number): string {
  return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
}

function parseUnittestCounts(output: string) {
  const okCounter = /(?:skipped|expected failures)=\d+/.source;
  const failedCounter = /(?:failures|errors|skipped|expected failures|unexpected successes)=\d+/.source;
  const summary = new RegExp(
    String.raw`^Ran (\d+) tests? in \d+(?:\.\d+)?s[ \t]*\r?\n(?:(?:-{3,})?[ \t]*\r?\n)*` +
    String.raw`(?:(NO TESTS RAN)|OK(?: \((${okCounter}(?:, ${okCounter})*)\))?|` +
    String.raw`(FAILED)(?: \((${failedCounter}(?:, ${failedCounter})*)\))?)[ \t]*\r?$`,
    "gm",
  );
  const match = [...output.matchAll(summary)].at(-1);
  if (!match) return;

  const [, totalText, noTestsRan, okCounters, failureStatus, failureCounters] = match;
  const total = Number(totalText);
  if (noTestsRan) return total === 0 ? { passed: 0, failed: 0, skipped: 0 } : undefined;
  const counters = new Map(
    [...(failureCounters ?? okCounters ?? "").matchAll(/([a-z ]+)=([0-9]+)/g)]
      .map(([, name, count]) => [name.trim(), Number(count)]),
  );
  const skipped = counters.get("skipped") ?? 0;
  const failed = failureStatus ? Math.max(1,
    (counters.get("failures") ?? 0) +
    (counters.get("errors") ?? 0) +
    (counters.get("unexpected successes") ?? 0),
  ) : 0;
  return { passed: Math.max(0, total - failed - skipped), failed, skipped };
}

const SUMMARY_COUNT_TOKEN = /\d+\s+(?:passed|failed|skipped|ignored|todo|pending|total)/i.source;
const SUMMARY_COUNTS_LINE = new RegExp(
  String.raw`^(?:${SUMMARY_COUNT_TOKEN})(?:[ \t]*(?:,|\|)[ \t]*(?:${SUMMARY_COUNT_TOKEN}))*(?:[ \t]*\(\d+\))?[ \t]*$`,
  "i",
);

function parseSummaryCounts(
  line: string,
  allowZeroTotal = false,
): { passed: number; failed: number; skipped: number } | null {
  const trimmed = line.trim();
  if (!SUMMARY_COUNTS_LINE.test(trimmed)) return null;
  return extractInlineCounts(trimmed)
    ?? (allowZeroTotal && /^0\s+total$/i.test(trimmed) ? { passed: 0, failed: 0, skipped: 0 } : null);
}

export function parseHostCheckOutput(
  rawOutput: string,
  exitCode: number,
  durationMs: number,
  nowIso: string,
  cwd?: string,
  kind?: FactoryCheckKind,
): ParsedCheckCounts {
  const clean = stripAnsi(rawOutput || "");
  const baseReport = parseStructuredTestOutput(clean, exitCode, "fast", durationMs, nowIso, null, null);

  let passed: number | undefined;
  let failed: number | undefined;
  let skipped: number | undefined;

  const cargoMatches = [...clean.matchAll(/test result:\s*\w+\.\s*(\d+)\s+passed;\s*(\d+)\s+failed;\s*(\d+)\s+ignored/gi)];
  const vitestCounts = [...clean.matchAll(/^\s*Tests\s+(.+)$/gim)]
    .map(match => parseSummaryCounts(match[1]!))
    .filter((counts): counts is NonNullable<typeof counts> => counts !== null)
    .at(-1) ?? null;
  const jestCounts = [...clean.matchAll(/^\s*Tests:\s*(.+)$/gim)]
    .map(match => parseSummaryCounts(match[1]!, true))
    .filter((counts): counts is NonNullable<typeof counts> => counts !== null)
    .at(-1) ?? null;
  const pytestBanner = [...clean.matchAll(/^=+[ \t]+(.+?)[ \t]+in[ \t]+[\d.]+s(?:[ \t]*\([^\r\n)]*\))?[ \t]*=+[ \t]*\r?$/gim)].at(-1)?.[1];
  const pytestBannerCounts = pytestBanner ? extractInlineCounts(pytestBanner) : null;
  const nodeFooterPass = [...clean.matchAll(/^\s*(?:ℹ|#)\s*pass\s+(\d+)\b/gim)].at(-1)?.[1];
  const nodeFooterFail = [...clean.matchAll(/^\s*(?:ℹ|#)\s*fail\s+(\d+)\b/gim)].at(-1)?.[1];
  const nodeFooterSkip = [...clean.matchAll(/^\s*(?:ℹ|#)\s*skipped\s+(\d+)\b/gim)].at(-1)?.[1];
  const goVerbosePass = [...clean.matchAll(/^---\s+PASS:/gm)].length;
  const goVerboseFail = [...clean.matchAll(/^---\s+FAIL:/gm)].length;
  const goVerboseSkip = [...clean.matchAll(/^---\s+SKIP:/gm)].length;
  const unittestCounts = parseUnittestCounts(clean);
  const goCoverage = /coverage: (?:\d+(?:\.\d+)?% of statements(?: in [^,\s]+(?:, [^,\s]+)*)?|\[no statements\])/.source;
  const goFilteredSummary = new RegExp(
    String.raw`^ok[ \t]+\S+[ \t]+(?:\d+(?:\.\d+)?s|\(cached\))(?:[ \t]+${goCoverage})?[ \t]+\[no tests to run\][ \t]*$`, "gm",
  );
  const goFilteredLocal = new RegExp(
    String.raw`^testing: warning: no tests to run\r?\nPASS\r?\n(?:${goCoverage}\r?\n)?ok[ \t]+\S+[ \t]+\d+(?:\.\d+)?s[ \t]*$`, "gm",
  );
  const goPkgFiltered = [...clean.matchAll(goFilteredSummary)].length + [...clean.matchAll(goFilteredLocal)].length;
  const goPkgPass = [...clean.matchAll(/^ok[ \t]+\S+/gm)].length - goPkgFiltered;
  const goPkgFail = [...clean.matchAll(/^FAIL[ \t]+\S+/gm)].length;
  const goPkgNoFiles = /^\?[ \t]+\S+[ \t]+\[no test files\][ \t]*$/m.test(clean);

  const hasStandardCounts =
    /(\d+)\s+(?:passed|failed)\b/i.test(clean) ||
    /\b(?:pass|fail)\s+\d+\b/i.test(clean);

  if (cargoMatches.length > 0) {
    passed = cargoMatches.reduce((sum, m) => sum + Number(m[1]), 0);
    failed = cargoMatches.reduce((sum, m) => sum + Number(m[2]), 0);
    skipped = cargoMatches.reduce((sum, m) => sum + Number(m[3]), 0);
  } else if (jestCounts) {
    ({ passed, failed, skipped } = jestCounts);
  } else if (vitestCounts) {
    ({ passed, failed, skipped } = vitestCounts);
  } else if (pytestBannerCounts && (pytestBannerCounts.passed > 0 || pytestBannerCounts.failed > 0)) {
    ({ passed, failed, skipped } = pytestBannerCounts);
  } else if (nodeFooterPass !== undefined || nodeFooterFail !== undefined) {
    passed = nodeFooterPass !== undefined ? Number(nodeFooterPass) : 0;
    failed = nodeFooterFail !== undefined ? Number(nodeFooterFail) : 0;
    skipped = nodeFooterSkip !== undefined ? Number(nodeFooterSkip) : 0;
  } else if (goVerbosePass + goVerboseFail + goVerboseSkip > 0) {
    passed = goVerbosePass;
    failed = goVerboseFail;
    skipped = goVerboseSkip;
  } else if (unittestCounts) {
    ({ passed, failed, skipped } = unittestCounts);
  } else if (!hasStandardCounts && (goPkgPass + goPkgFail + goPkgFiltered > 0 || goPkgNoFiles)) {
    passed = goPkgPass;
    failed = goPkgFail;
    skipped = 0;
  } else if (hasStandardCounts) {
    passed = baseReport.passed;
    failed = baseReport.failed;
    skipped = baseReport.skipped;
  } else {
    const pytestEmptyCounts = /^(?:no tests ran|(?:\d+ warnings?, )*\d+ (?:skipped|deselected))(?:, \d+ (?:skipped|deselected|warnings?))*$/i;
    const pytestQuietEmpty = [...clean.matchAll(/^(.+?) in \d+(?:\.\d+)?s[ \t]*$/gm)]
      .findLast(match => pytestEmptyCounts.test(match[1]!))?.[1];
    const pytestEmpty = pytestQuietEmpty ?? (pytestEmptyCounts.test(pytestBanner ?? "") ? pytestBanner : undefined);
    if (pytestEmpty || pytestBannerCounts || /^[ \t]*No test(?:s| files) found, exiting with code \d+[ \t]*$/m.test(clean)) {
      passed = 0;
      failed = 0;
      skipped = (pytestEmpty ? extractInlineCounts(pytestEmpty) : pytestBannerCounts)?.skipped ?? 0;
    }
  }

  const issue = getCheckIssue({ exitCode, passed, failed, kind });
  const countPrefix = passed !== undefined && failed !== undefined
    ? `${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ""}`
    : null;
  let summary: string;
  if (issue === UNKNOWN_TEST_EVIDENCE) {
    summary = issue;
  } else if (issue === EMPTY_TEST_EVIDENCE) {
    summary = `${countPrefix} | ${issue}`;
  } else {
    const lines = sanitizeCheckSummary(clean, cwd).split("\n").map(line => line.trim()).filter(Boolean);
    if (issue) {
      const diagnostics = summarizeCheckFailure(lines).map(line => clipCheckSummary(line, 110));
      summary = [countPrefix, `验证失败 (${issue})`, ...diagnostics].filter(Boolean).join(" | ");
    } else {
      summary = lines.slice(-3).join(" | ") || "验证通过";
      if (countPrefix && !/passed|pass /i.test(summary)) {
        summary = `${countPrefix} | ${summary}`;
      }
    }
  }

  return {
    ...(passed !== undefined ? { passed } : {}),
    ...(failed !== undefined ? { failed } : {}),
    ...(skipped !== undefined ? { skipped } : {}),
    summary: clipCheckSummary(summary, 400),
  };
}

function unrefTimer(timer: unknown): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer && typeof (timer as { unref?: unknown }).unref === "function") {
    (timer as { unref: () => void }).unref();
  }
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {}
  }
}

function appendBounded(chunks: Buffer[], totalRef: { bytes: number }, chunk: Buffer, limit: number): void {
  chunks.push(chunk);
  totalRef.bytes += chunk.length;
  while (totalRef.bytes > limit && chunks.length > 1) {
    const dropped = chunks.shift()!;
    totalRef.bytes -= dropped.length;
  }
}

async function runSingleSegment(
  segment: HostCommandSegment,
  options: {
    cwd: string;
    timeoutMs: number;
    idleMs?: number;
    signal?: AbortSignal;
    extraEnv: Record<string, string | undefined>;
  },
): Promise<{ exitCode: number; output: string; timedOut: boolean; aborted: boolean }> {
  if (options.signal?.aborted) {
    return { exitCode: 130, output: "命令已取消\n", timedOut: false, aborted: true };
  }

  return new Promise((resolveRun) => {
    const chunks: Buffer[] = [];
    const totalRef = { bytes: 0 };
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killEscalation: ReturnType<typeof setTimeout> | null = null;

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...options.extraEnv,
      ...segment.env,
    };
    delete childEnv.NODE_TEST_CONTEXT;

    const child = spawn(segment.file, segment.args, {
      cwd: options.cwd,
      shell: false,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnv,
    });

    const terminate = () => {
      killProcessGroup(child, "SIGTERM");
      if (killEscalation === null) {
        killEscalation = setTimeout(() => {
          killProcessGroup(child, "SIGKILL");
        }, 1000);
        unrefTimer(killEscalation);
      }
    };

    let timeoutReason = "总时限 " + options.timeoutMs + "ms";
    const expire = () => {
      if (settled || timedOut || aborted) return;
      timedOut = true;
      terminate();
    };
    const timer = setTimeout(expire, options.timeoutMs);
    unrefTimer(timer);
    let lastOutput = performance.now();
    let idle: ReturnType<typeof setTimeout> | undefined;
    const checkIdle = () => {
      if (!options.idleMs || settled || timedOut || aborted) return;
      const remaining = options.idleMs - (performance.now() - lastOutput);
      if (remaining > 0) {
        idle = setTimeout(checkIdle, Math.ceil(remaining));
        unrefTimer(idle);
      } else {
        timeoutReason = "无输出 " + options.idleMs + "ms";
        expire();
      }
    };
    if (options.idleMs && options.idleMs < options.timeoutMs) checkIdle();

    const onAbort = () => {
      aborted = true;
      terminate();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(idle);
      if (killEscalation !== null) {
        clearTimeout(killEscalation);
        killEscalation = null;
      }
      options.signal?.removeEventListener("abort", onAbort);
    };

    const finish = (exitCode: number, trailingNote?: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      let output = Buffer.concat(chunks).toString("utf8");
      if (trailingNote) {
        output = output ? `${output}\n${trailingNote}` : trailingNote;
      }
      resolveRun({ exitCode, output, timedOut, aborted });
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (chunk.length) lastOutput = performance.now();
      appendBounded(chunks, totalRef, chunk, MAX_CAPTURE_BYTES);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (chunk.length) lastOutput = performance.now();
      appendBounded(chunks, totalRef, chunk, MAX_CAPTURE_BYTES);
    });

    child.once("error", (error: Error) => {
      const code = (error as NodeJS.ErrnoException).code === "ENOENT" ? 127 : 1;
      finish(code, error.message);
    });

    child.once("close", (code, sig) => {
      if (timedOut) {
        finish(124, `命令执行超时（${timeoutReason}）并已终止进程树`);
        return;
      }
      if (aborted) {
        finish(130, "命令已取消并终止进程树");
        return;
      }
      if (typeof code === "number") {
        finish(code);
        return;
      }
      finish(sig ? 128 : 1, sig ? `进程因信号 ${sig} 终止` : undefined);
    });
  });
}

export async function runHostCheck(options: HostCheckOptions): Promise<FactoryCheckRun> {
  const now = options.now ?? (() => new Date().toISOString());
  const startedAt = Date.now();
  const projectCmds = await resolveDeclaredProjectCommands(options.cwd);
  const requestedCommand = options.command?.trim() || projectCmds.defaultCommand || "git diff --check";
  const allDeclared = [...projectCmds.declaredCommands, ...(options.declaredCommands ?? [])];

  const validation = validateHostCheckCommand(requestedCommand, allDeclared);
  if (!validation.ok) {
    throw new HostCheckRejectedError(requestedCommand, validation.reason);
  }

  const budget = checkBudget(validation.normalized, options.kind ?? validation.kind, options.timeoutMs);
  const extraEnv: Record<string, string | undefined> = {
    CI: "1",
    ...(options.previewUrl ? { PREVIEW_URL: options.previewUrl } : {}),
  };

  const combinedOutputs: string[] = [];
  let finalExitCode = 0;
  let aborted = Boolean(options.signal?.aborted);

  if (aborted) {
    combinedOutputs.push("命令已取消\n");
    finalExitCode = 130;
  } else {
    for (const segment of validation.segments) {
      const elapsed = Date.now() - startedAt;
      const remainingMs = budget.total - elapsed;
      if (remainingMs <= 0) {
        combinedOutputs.push("命令执行超时，已达到总时限");
        finalExitCode = 124;
        break;
      }
      const result = await runSingleSegment(segment, {
        cwd: options.cwd,
        timeoutMs: remainingMs,
        idleMs: options.idleTimeoutMs ?? budget.idle,
        signal: options.signal,
        extraEnv,
      });
      if (result.output) combinedOutputs.push(result.output);
      finalExitCode = result.exitCode;
      if (result.aborted) {
        aborted = true;
      }
      if (finalExitCode !== 0 || result.timedOut || result.aborted) {
        break;
      }
    }
  }

  const isAborted = aborted || Boolean(options.signal?.aborted);
  const durationMs = Math.max(0, Date.now() - startedAt);
  const finishedIso = now();
  const combinedText = combinedOutputs.join("\n");
  const checkId = `chk_${randomUUID().slice(0, 12)}`;
  const kind = options.kind ?? validation.kind;

  let logUrl: string | null = null;
  if (options.reports && !isAborted) {
    const header = `$ ${validation.normalized}\nexitCode=${finalExitCode} durationMs=${durationMs}\n\n`;
    logUrl = await options.reports.writeTextReport(
      options.runId,
      `${checkId}.txt`,
      `${header}${combinedText}`.slice(-MAX_CAPTURE_BYTES),
    );
  }

  const parsed = parseHostCheckOutput(combinedText, finalExitCode, durationMs, finishedIso, options.cwd, kind);

  return FactoryCheckRunSchema.parse({
    id: checkId,
    command: validation.normalized,
    kind,
    exitCode: finalExitCode,
    ...(parsed.passed !== undefined ? { passed: parsed.passed } : {}),
    ...(parsed.failed !== undefined ? { failed: parsed.failed } : {}),
    ...(parsed.skipped !== undefined ? { skipped: parsed.skipped } : {}),
    durationMs,
    summary: parsed.summary,
    logUrl,
    at: finishedIso,
    source: "local-host",
    ...(options.repoId ? { repoId: options.repoId } : {}),
    ...(options.repoName ? { repoName: options.repoName } : {}),
  });
}

function isExcludedSyncPath(relPath: string, excludes: readonly string[]): boolean {
  const parts = relPath.split("/");
  return excludes.some(pattern => {
    const clean = pattern.replace(/^\/+|\/+$/g, "");
    if (!clean) return false;
    return relPath === clean || relPath.startsWith(clean + "/") || parts.includes(clean);
  });
}

export function buildSyncTarArgs(
  archivePath: string,
  listFile: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  return [
    ...(platform === "darwin" ? ["--no-xattrs", "--no-mac-metadata"] : []),
    "-czf",
    archivePath,
    "--null",
    "-T",
    listFile,
  ];
}

async function collectSyncBundle(
  cwd: string,
  extraExcludes: readonly string[],
  execImpl: RemoteExecFn,
): Promise<{ files: string[]; archiveBytes: Buffer; contentHash: string }> {
  const excludes = [...new Set([...DEFAULT_SYNC_EXCLUDES, ...extraExcludes])];
  const listed = await execImpl("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd,
    timeout: 15_000,
  });
  const files = listed.stdout
    .split("\0")
    .filter(item => item.length > 0 && !isExcludedSyncPath(item, excludes))
    .sort();
  const stageDir = await mkdtemp(join(tmpdir(), "paseo-factory-sync-"));
  try {
    const listFile = join(stageDir, "files.lst");
    const archivePath = join(stageDir, "bundle.tar.gz");
    await writeFile(listFile, files.join("\0"), "utf8");
    if (files.length > 0) {
      await execImpl("tar", buildSyncTarArgs(archivePath, listFile), {
        cwd,
        timeout: 45_000,
        env: { COPYFILE_DISABLE: "1" },
      });
    } else {
      await writeFile(archivePath, Buffer.alloc(0));
    }
    const archiveBytes = await readFile(archivePath);
    const contentHash = createHash("sha256").update(archiveBytes).digest("hex").slice(0, 16);
    return { files, archiveBytes, contentHash };
  } finally {
    await rm(stageDir, { recursive: true, force: true });
  }
}

function toRemoteDockerSettings(dockerEnv: FactoryDockerEnv): FactoryRemoteSettings {
  return FactoryRemoteSettingsSchema.parse({
    previewEnabled: true,
    previewRuntimeMode: "remote-docker",
    remoteDockerHost: dockerEnv.sshHost,
    remotePreviewDomain: dockerEnv.previewDomain,
    remoteNetworkName: dockerEnv.networkName,
    remoteBaseDir: dockerEnv.baseDir || "/var/tmp/paseo-factory-runs",
    previewTtlMinutes: dockerEnv.ttlMinutes,
  });
}

const SAFE_SSH_HOST_RE = /^[^\s\u0000-\u001f]+$/;

function parseDockerProbeVersions(stdout: string): { dockerVersion: string | null; composeVersion: string | null } {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const dockerVersion = lines[0] ?? null;
  const composeVersion = lines[1] ?? null;
  return { dockerVersion, composeVersion };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function truncateUtf8Buffer(buf: Buffer, maxBytes: number): string {
  if (buf.length <= maxBytes) return buf.toString("utf8");
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString("utf8");
}

function parseNumstatZ(raw: string): Map<string, { insertions: number; deletions: number }> {
  const map = new Map<string, { insertions: number; deletions: number }>();
  const parts = raw.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry) continue;
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(entry);
    if (!match) continue;
    const insertions = match[1] === "-" ? 0 : Number(match[1]);
    const deletions = match[2] === "-" ? 0 : Number(match[2]);
    let filePath = match[3]!;
    if (filePath === "") {
      filePath = parts[i + 2] ?? parts[i + 1] ?? "";
      i += 2;
    }
    if (filePath) {
      map.set(filePath, { insertions, deletions });
    }
  }
  return map;
}

function parseNameStatusZ(raw: string): Map<string, string> {
  const map = new Map<string, string>();
  const parts = raw.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const statusToken = parts[i];
    if (!statusToken) continue;
    const code = statusToken[0] ?? "M";
    if (code === "R" || code === "C") {
      const nextPath = parts[i + 2] ?? parts[i + 1] ?? "";
      if (nextPath) map.set(nextPath, code);
      i += 2;
    } else {
      const filePath = parts[i + 1] ?? "";
      if (filePath) map.set(filePath, code);
      i += 1;
    }
  }
  return map;
}

function parseUntrackedFromPorcelainZ(raw: string): string[] {
  const untracked: string[] = [];
  const parts = raw.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (xy === "??" && filePath) {
      untracked.push(filePath);
    } else if (xy.includes("R") || xy.includes("C")) {
      i += 1;
    }
  }
  return untracked;
}

function parseStatusPathsFromPorcelainZ(raw: string): string[] {
  const paths = new Set<string>();
  const parts = raw.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (filePath) paths.add(filePath);
    if (xy.includes("R") || xy.includes("C")) {
      const origPath = parts[i + 1];
      if (origPath) paths.add(origPath);
      i += 1;
    }
  }
  return [...paths].sort();
}

function parseCachedDiffPathsZ(raw: string): string[] {
  const paths = new Set<string>();
  const parts = raw.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const header = parts[i];
    if (!header || !header.startsWith(":")) continue;
    const statusToken = header.split(" ").at(-1) ?? "";
    const code = statusToken[0] ?? "";
    const firstPath = parts[i + 1] ?? "";
    if (firstPath) paths.add(firstPath);
    if (code === "R" || code === "C") {
      const secondPath = parts[i + 2] ?? "";
      if (secondPath) paths.add(secondPath);
      i += 2;
    } else {
      i += 1;
    }
  }
  return [...paths];
}

type GitCaptureOptions = {
  maxBufferBytes?: number;
  timeoutMs?: number;
};

type GitCaptureResult = {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | string | null;
  error: string;
};

async function runGitCapture(
  cwd: string,
  args: readonly string[],
  options?: GitCaptureOptions,
): Promise<GitCaptureResult> {
  try {
    const res = await execFileAsync("git", [...args], {
      cwd,
      timeout: options?.timeoutMs ?? 15_000,
      maxBuffer: options?.maxBufferBytes ?? 8 * 1024 * 1024,
    });
    return { ok: true, stdout: res.stdout, stderr: res.stderr, code: 0, error: "" };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & {
      stderr?: string | Buffer;
    };
    const stderr =
      typeof err.stderr === "string"
        ? err.stderr
        : Buffer.isBuffer(err.stderr)
          ? err.stderr.toString("utf8")
          : "";
    return {
      ok: false,
      stdout: "",
      stderr,
      code: err.code ?? null,
      error: stderr.trim() || errorMessage(error),
    };
  }
}

async function resolveGitHeadState(
  cwd: string,
  gitOpts?: GitCaptureOptions,
): Promise<{ hasHead: true; headSha: string } | { hasHead: false; unbornRef: string }> {
  const headRes = await runGitCapture(cwd, ["rev-parse", "--verify", "HEAD^{commit}"], gitOpts);
  if (headRes.ok) {
    const headSha = headRes.stdout.trim();
    if (!headSha) {
      throw new Error("git rev-parse HEAD 返回为空");
    }
    return { hasHead: true, headSha };
  }
  const [insideRes, symRes] = await Promise.all([
    runGitCapture(cwd, ["rev-parse", "--is-inside-work-tree"], gitOpts),
    runGitCapture(cwd, ["symbolic-ref", "--quiet", "HEAD"], gitOpts),
  ]);
  const unbornRef = symRes.stdout.trim();
  if (
    insideRes.ok &&
    insideRes.stdout.trim() === "true" &&
    symRes.ok &&
    unbornRef.length > 0 &&
    headRes.code === 128
  ) {
    const refCheck = await runGitCapture(cwd, ["show-ref", "--verify", "--quiet", unbornRef], gitOpts);
    if (!refCheck.ok && refCheck.code === 1) {
      return { hasHead: false, unbornRef };
    }
  }
  throw new Error(`git rev-parse HEAD 失败：${headRes.error}`);
}

function updateHashField(hash: ReturnType<typeof createHash>, tag: string, value: string): void {
  hash.update(tag);
  hash.update(":");
  hash.update(String(Buffer.byteLength(value, "utf8")));
  hash.update(":");
  hash.update(value);
  hash.update("\0");
}

async function hashFileContents(fullPath: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const fileHash = createHash("sha256");
    const stream = createReadStream(fullPath);
    stream.on("data", (chunk: Buffer | string) => fileHash.update(chunk));
    stream.once("error", rejectHash);
    stream.once("end", () => resolveHash(fileHash.digest("hex")));
  });
}

async function hashWorktreeDirectory(
  fullPath: string,
  options: WorktreeFingerprintOptions,
  depth: number,
): Promise<string> {
  if (depth < 2) {
    let hasGitEntry = false;
    try {
      await lstat(join(fullPath, ".git"));
      hasGitEntry = true;
    } catch {}
    if (hasGitEntry) {
      const nested = await collectWorktreeFingerprintInternal({ ...options, cwd: fullPath }, depth + 1);
      return `git:${nested}`;
    }
  }
  const entries = await readdir(fullPath, { withFileTypes: true });
  const dirHash = createHash("sha256");
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of sorted) {
    const kind = entry.isSymbolicLink() ? "l" : entry.isDirectory() ? "d" : entry.isFile() ? "f" : "o";
    updateHashField(dirHash, kind, entry.name);
  }
  return `entries:${dirHash.digest("hex")}`;
}

async function collectWorktreeFingerprintInternal(
  options: WorktreeFingerprintOptions,
  depth: number,
): Promise<string> {
  const cwd = options.cwd;
  const gitOpts: GitCaptureOptions = {
    maxBufferBytes: options.maxBufferBytes,
    timeoutMs: options.timeoutMs,
  };
  const [headState, statusRes, cachedDiffRes] = await Promise.all([
    resolveGitHeadState(cwd, gitOpts),
    runGitCapture(cwd, ["status", "--porcelain=v1", "--untracked-files=all", "-z"], gitOpts),
    runGitCapture(cwd, ["diff", "--cached", "--raw", "-z", "--no-abbrev"], gitOpts),
  ]);
  if (!statusRes.ok) {
    throw new Error(`git status 失败：${statusRes.error}`);
  }
  if (!cachedDiffRes.ok) {
    throw new Error(`git diff --cached 失败：${cachedDiffRes.error}`);
  }

  const digest = createHash("sha256");
  updateHashField(
    digest,
    "head",
    headState.hasHead ? `commit:${headState.headSha}` : `unborn:${headState.unbornRef}`,
  );
  updateHashField(digest, "status", statusRes.stdout);
  updateHashField(digest, "cached", cachedDiffRes.stdout);

  const candidatePaths = [
    ...new Set([
      ...parseStatusPathsFromPorcelainZ(statusRes.stdout),
      ...parseCachedDiffPathsZ(cachedDiffRes.stdout),
    ]),
  ].sort();

  for (const relPath of candidatePaths) {
    const normalizedRel = relPath.replace(/\/+$/, "") || relPath;
    const fullPath = join(cwd, normalizedRel);
    let info;
    try {
      info = await lstat(fullPath);
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === "ENOENT" || err.code === "ENOTDIR") {
        updateHashField(digest, "entry", `${relPath}\0missing`);
        continue;
      }
      throw new Error(`读取工作树文件元信息失败（${relPath}）：${errorMessage(error)}`);
    }
    if (info.isSymbolicLink()) {
      const target = await readlink(fullPath);
      updateHashField(digest, "entry", `${relPath}\0symlink\0${target}`);
    } else if (info.isFile()) {
      const mode = (info.mode & 0o777).toString(8);
      const contentSha = await hashFileContents(fullPath);
      updateHashField(digest, "entry", `${relPath}\0file\0${mode}\0${contentSha}`);
    } else if (info.isDirectory()) {
      const nestedDigest = await hashWorktreeDirectory(fullPath, options, depth);
      updateHashField(digest, "entry", `${relPath}\0dir\0${nestedDigest}`);
    } else {
      updateHashField(digest, "entry", `${relPath}\0other\0${info.mode}`);
    }
  }

  return digest.digest("hex");
}

export async function collectWorktreeFingerprint(
  options: WorktreeFingerprintOptions,
): Promise<string> {
  return collectWorktreeFingerprintInternal(options, 0);
}

async function streamBoundedGitDiff(
  cwd: string,
  args: readonly string[],
  maxBytes: number,
  timeoutMs = 15_000,
): Promise<{ ok: true; patch: string; truncated: boolean } | { ok: false; error: string }> {
  return new Promise((resolveDiff) => {
    const chunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let received = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;

    const child = spawn("git", [...args], {
      cwd,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {}
    }, timeoutMs);
    unrefTimer(timer);

    const finishError = (message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveDiff({ ok: false, error: message });
    };

    const finishClose = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (timedOut) {
        resolveDiff({ ok: false, error: `git ${args[0] ?? "diff"} 执行超时` });
        return;
      }
      if (!truncated && (code !== 0 || signal !== null)) {
        const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
        resolveDiff({
          ok: false,
          error:
            stderrText ||
            `git ${args[0] ?? "diff"} 异常退出（code=${String(code)}, signal=${String(signal)}）`,
        });
        return;
      }
      const merged = Buffer.concat(chunks);
      if (merged.length > maxBytes) {
        truncated = true;
      }
      resolveDiff({
        ok: true,
        patch: truncateUtf8Buffer(merged, maxBytes),
        truncated,
      });
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (truncated) return;
      const remaining = maxBytes + 1 - received;
      if (chunk.length >= remaining) {
        chunks.push(chunk.subarray(0, remaining));
        received += remaining;
        truncated = true;
        try {
          child.kill("SIGTERM");
        } catch {}
      } else {
        chunks.push(chunk);
        received += chunk.length;
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrChunks.length < 16) {
        stderrChunks.push(chunk.subarray(0, 4096));
      }
    });

    child.once("error", (err) => finishError(errorMessage(err)));
    child.once("close", finishClose);
  });
}

async function inspectUntrackedFile(
  cwd: string,
  relPath: string,
): Promise<{ lines: number; previewBlock: string | null }> {
  try {
    const fullPath = join(cwd, relPath);
    const info = await stat(fullPath);
    if (!info.isFile()) return { lines: 0, previewBlock: null };
    if (info.size === 0) {
      return {
        lines: 0,
        previewBlock: `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n`,
      };
    }
    if (info.size > MAX_UNTRACKED_PREVIEW_BYTES) {
      return { lines: 0, previewBlock: null };
    }
    const raw = await readFile(fullPath);
    if (raw.includes(0)) {
      return {
        lines: 0,
        previewBlock: `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\nBinary file ${relPath} added\n`,
      };
    }
    const text = raw.toString("utf8");
    const split = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
    const body = split.map(line => `+${line}`).join("\n");
    return {
      lines: split.length,
      previewBlock: `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${split.length} @@\n${body}\n`,
    };
  } catch {
    return { lines: 0, previewBlock: null };
  }
}

export async function collectWorktreeDiff(options: WorktreeDiffOptions): Promise<FactoryDiff> {
  const maxPatchBytes = Math.max(1024, options.maxPatchBytes ?? DEFAULT_MAX_PATCH_BYTES);
  const cwd = options.cwd;
  const gitOpts: GitCaptureOptions = {
    maxBufferBytes: options.maxBufferBytes,
    timeoutMs: options.timeoutMs,
  };

  const headState = await resolveGitHeadState(cwd, gitOpts);

  const branchRes = await runGitCapture(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], gitOpts);
  let branch = branchRes.ok ? branchRes.stdout.trim() : "";
  if (!branch || branch === "HEAD") {
    const symbolic = await runGitCapture(cwd, ["symbolic-ref", "--short", "HEAD"], gitOpts);
    if (symbolic.ok && symbolic.stdout.trim()) {
      branch = symbolic.stdout.trim();
    } else if (headState.hasHead) {
      branch = headState.headSha.slice(0, 7);
    } else {
      branch = "HEAD";
    }
  }

  let resolvedBaseSha: string | null = null;
  const candidateBase = options.baseSha?.trim() ?? "";
  if (candidateBase) {
    const validSyntax = !candidateBase.startsWith("-") && /^[a-zA-Z0-9._/@^~-]+$/.test(candidateBase);
    if (validSyntax) {
      const verified = await runGitCapture(cwd, ["rev-parse", "--verify", `${candidateBase}^{commit}`], gitOpts);
      if (verified.ok && verified.stdout.trim()) {
        resolvedBaseSha = verified.stdout.trim();
      }
    }
    if (!resolvedBaseSha && options.strictBaseSha) {
      throw new Error(`无法解析指定基线提交 ${candidateBase}`);
    }
  }

  const diffRefArgs = resolvedBaseSha ? [resolvedBaseSha] : headState.hasHead ? ["HEAD"] : ["--cached"];

  const [statRes, numstatRes, nameStatusRes, statusRes, patchRes] = await Promise.all([
    runGitCapture(cwd, ["diff", "--stat", ...diffRefArgs], gitOpts),
    runGitCapture(cwd, ["diff", "--numstat", "-z", ...diffRefArgs], gitOpts),
    runGitCapture(cwd, ["diff", "--name-status", "-z", ...diffRefArgs], gitOpts),
    runGitCapture(cwd, ["status", "--porcelain=v1", "--untracked-files=all", "-z"], gitOpts),
    streamBoundedGitDiff(cwd, ["diff", ...diffRefArgs], maxPatchBytes, options.timeoutMs),
  ]);
  if (!statRes.ok) throw new Error(`git diff --stat 失败：${statRes.error}`);
  if (!numstatRes.ok) throw new Error(`git diff --numstat 失败：${numstatRes.error}`);
  if (!nameStatusRes.ok) throw new Error(`git diff --name-status 失败：${nameStatusRes.error}`);
  if (!statusRes.ok) throw new Error(`git status 失败：${statusRes.error}`);
  if (!patchRes.ok) throw new Error(`git diff 失败：${patchRes.error}`);

  const numstatMap = parseNumstatZ(numstatRes.stdout);
  const statusMap = parseNameStatusZ(nameStatusRes.stdout);
  const untrackedPaths = parseUntrackedFromPorcelainZ(statusRes.stdout);

  const fileOrder = new Set<string>([...statusMap.keys(), ...numstatMap.keys()]);
  const files: FactoryDiffFile[] = [];

  for (const filePath of fileOrder) {
    const counts = numstatMap.get(filePath) ?? { insertions: 0, deletions: 0 };
    files.push({
      path: filePath,
      status: statusMap.get(filePath) ?? "M",
      insertions: counts.insertions,
      deletions: counts.deletions,
    });
  }

  let patch = patchRes.patch;
  let truncated = patchRes.truncated;
  let patchByteLen = Buffer.byteLength(patch, "utf8");
  const untrackedStatLines: string[] = [];

  for (const relPath of untrackedPaths) {
    if (fileOrder.has(relPath)) continue;
    const inspected = await inspectUntrackedFile(cwd, relPath);
    files.push({
      path: relPath,
      status: "??",
      insertions: inspected.lines,
      deletions: 0,
    });
    untrackedStatLines.push(` ${relPath} | ${inspected.lines} ${"+".repeat(Math.min(20, inspected.lines))} (untracked)`);
    if (inspected.previewBlock) {
      const separator = patch.length > 0 && !patch.endsWith("\n") ? "\n" : "";
      const addition = `${separator}${inspected.previewBlock}`;
      const addBytes = Buffer.byteLength(addition, "utf8");
      if (!truncated && patchByteLen + addBytes <= maxPatchBytes) {
        patch += addition;
        patchByteLen += addBytes;
      } else {
        truncated = true;
      }
    }
  }

  const statParts = [statRes.stdout.trimEnd(), ...untrackedStatLines].filter(Boolean);
  const statText = statParts.join("\n");

  return FactoryDiffSchema.parse({
    branch,
    baseSha: resolvedBaseSha,
    stat: statText,
    files,
    patch,
    truncated,
  });
}

export class HostChecksManager {
  private readonly now: () => string;
  private readonly execImpl: RemoteExecFn;
  private readonly lookupImpl: DnsLookupFn;
  private readonly defaultTimeoutMs?: number;
  private readonly localRuntime: LocalPreviewRuntime;
  private readonly remoteDocker: RemoteDockerRuntime;
  private readonly remoteLeases = new Map<string, RemoteLeaseRecord>();
  private readonly runPreviewLeaseKeys = new Map<string, Set<string>>();

  private trackPreviewLeaseKey(runId: string, leaseKey: string): void {
    let keys = this.runPreviewLeaseKeys.get(runId);
    if (!keys) {
      keys = new Set();
      this.runPreviewLeaseKeys.set(runId, keys);
    }
    keys.add(leaseKey);
  }

  constructor(deps: HostChecksManagerDeps = {}) {
    this.now = deps.now ?? (() => new Date().toISOString());
    this.execImpl = deps.execFile ?? defaultRemoteExec;
    this.lookupImpl = deps.lookup ?? defaultDnsLookup;
    this.defaultTimeoutMs = deps.defaultTimeoutMs;
    this.localRuntime = new LocalPreviewRuntime({
      now: this.now,
      reportsRoot: deps.reportsRoot,
      fetch: deps.fetch ?? undefined,
      createReportServer: deps.createReportServer,
    });
    this.remoteDocker = new RemoteDockerRuntime({
      execFile: this.execImpl,
      fetch: resolveRemotePreviewFetch(deps),
      lookup: this.lookupImpl,
      now: this.now,
    });
  }

  get reports(): LocalReportServer {
    return this.localRuntime.reports;
  }

  async runHostCheck(
    options: Omit<HostCheckOptions, "reports" | "now"> & { now?: () => string },
  ): Promise<FactoryCheckRun> {
    return runHostCheck({
      ...options,
      timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs,
      reports: this.localRuntime.reports,
      now: options.now ?? this.now,
    });
  }

  async syncHybridPreview(options: HybridPreviewOptions): Promise<FactoryPreview> {
    const leaseKey = options.leaseKey?.trim() || options.runId;
    let plan: ResolvedPreviewPlan;
    try {
      plan = await loadFactoryProjectConfig(options.cwd, "auto", "local");
    } catch (error) {
      if (!options.previousPreviewMayHoldLease) this.trackPreviewLeaseKey(options.runId, leaseKey);
      return FactoryPreviewSchema.parse({
        status: "failed",
        source: "local-host",
        url: null,
        note: `读取项目预览配置失败：${errorMessage(error).slice(0, 260)}`,
        updatedAt: this.now(),
      });
    }

    const selectedPreview =
      options.previewEnv !== undefined
        ? options.previewEnv
        : resolveDockerEnvByRole(options.settings, "preview", options.previewEnvId);
    const wantsRemoteDocker =
      Boolean(
        selectedPreview &&
        selectedPreview.role === "preview" &&
        selectedPreview.mode === "ssh" &&
        selectedPreview.sshHost.trim().length > 0,
      ) &&
      plan.source === "config" &&
      plan.target === "remote-docker";

    this.trackPreviewLeaseKey(options.runId, leaseKey);

    if (wantsRemoteDocker && selectedPreview) {
      const remoteSettings = toRemoteDockerSettings(selectedPreview);
      const marker = randomUUID();
      const composeFile = plan.config.preview?.composeFile ?? "docker-compose.yml";
      const remoteLease = { marker, composeFile, binding: previewBinding(options.runId, leaseKey, selectedPreview, composeFile, marker) };
      const existingLease = this.remoteLeases.get(leaseKey);
      try {
        const bundle = await collectSyncBundle(
          options.cwd,
          plan.config.preview?.syncExclude ?? [],
          this.execImpl,
        );
        const env = await this.remoteDocker.sync(
          remoteSettings,
          { id: leaseKey, cwd: options.cwd, previewEnv: existingLease?.env ?? null, previewMarker: marker },
          plan,
          {
            files: bundle.files,
            archiveBytes: bundle.archiveBytes,
            extraEnv: options.extraEnv,
            networkAlias: options.networkAlias,
          },
        );
        this.remoteLeases.set(leaseKey, { env, settings: remoteSettings, marker });
        return FactoryPreviewSchema.parse({
          status: "ready",
          source: "remote-docker",
          url: env.previewUrl,
          remoteLease,
          note: "远端 Docker 预览已就绪",
          updatedAt: this.now(),
        });
      } catch (error) {
        if (error instanceof RemoteLeaseError) {
          this.remoteLeases.set(leaseKey, { env: error.lease, settings: remoteSettings, marker });
        }
        return FactoryPreviewSchema.parse({
          status: "failed",
          source: "remote-docker",
          url: null,
          remoteLease: error instanceof RemoteLeaseError ? remoteLease : undefined,
          note: `远端 Docker 预览启动失败（不阻断验收）：${errorMessage(error).slice(0, 260)}`,
          updatedAt: this.now(),
        });
      }
    }

    let localPlan = plan;
    if (plan.target === "remote-docker") {
      try {
        localPlan = await loadFactoryProjectConfig(options.cwd, "local", "local");
      } catch {
        localPlan = plan;
      }
    }

    const devCommand = localPlan.config.preview?.devCommand?.trim();
    if (!devCommand) {
      return FactoryPreviewSchema.parse({
        status: "unavailable",
        source: "local-host",
        url: null,
        note: PREVIEW_UNAVAILABLE_NOTE,
        updatedAt: this.now(),
      });
    }

    try {
      const env = await this.localRuntime.syncLocalPreview(leaseKey, options.cwd, localPlan, options.extraEnv);
      return FactoryPreviewSchema.parse({
        status: "ready",
        source: "local-host",
        url: env.previewUrl,
        note: "本地预览服务已就绪",
        updatedAt: this.now(),
      });
    } catch (error) {
      return FactoryPreviewSchema.parse({
        status: "failed",
        source: "local-host",
        url: null,
        note: `本地预览启动失败（不阻断验收）：${errorMessage(error).slice(0, 260)}`,
        updatedAt: this.now(),
      });
    }
  }

  async deployStagingEnvironment(options: DeployStagingOptions): Promise<FactoryPreview> {
    const env = FactoryDockerEnvSchema.parse(options.stagingEnv);
    if (env.role !== "staging") {
      throw new Error(`环境「${env.name}」不是 Staging 环境`);
    }
    let plan: ResolvedPreviewPlan;
    try {
      plan = await loadFactoryProjectConfig(
        options.cwd,
        env.mode === "ssh" ? "remote-docker" : "local",
        env.mode === "ssh" ? "remote-docker" : "local",
      );
    } catch (error) {
      return FactoryPreviewSchema.parse({
        status: "failed",
        source: env.mode === "ssh" ? "remote-docker" : "local-host",
        url: null,
        note: `读取项目部署配置失败：${errorMessage(error).slice(0, 260)}`,
        updatedAt: this.now(),
      });
    }

    const leaseKey = options.leaseKey?.trim() || `staging:${options.runId}`;
    if (env.mode === "ssh") {
      if (!env.sshHost.trim()) {
        throw new Error(`Staging 环境「${env.name}」未配置 SSH Host`);
      }
      const remoteSettings = toRemoteDockerSettings(env);
      const existingLease = this.remoteLeases.get(leaseKey);
      try {
        const bundle = await collectSyncBundle(
          options.cwd,
          plan.config.preview?.syncExclude ?? [],
          this.execImpl,
        );
        const deployed = await this.remoteDocker.sync(
          remoteSettings,
          { id: leaseKey, cwd: options.cwd, previewEnv: existingLease?.env ?? null },
          plan,
          {
            files: bundle.files,
            archiveBytes: bundle.archiveBytes,
            extraEnv: options.extraEnv,
            networkAlias: options.networkAlias,
          },
        );
        this.remoteLeases.set(leaseKey, { env: deployed, settings: remoteSettings });
        return FactoryPreviewSchema.parse({
          status: "ready",
          source: "remote-docker",
          url: deployed.previewUrl,
          note: `Staging（${env.name}）已发布就绪`,
          updatedAt: this.now(),
        });
      } catch (error) {
        if (error instanceof RemoteLeaseError) {
          this.remoteLeases.set(leaseKey, { env: error.lease, settings: remoteSettings });
        }
        return FactoryPreviewSchema.parse({
          status: "failed",
          source: "remote-docker",
          url: null,
          note: `Staging（${env.name}）发布失败：${errorMessage(error).slice(0, 260)}`,
          updatedAt: this.now(),
        });
      }
    }

    const devCommand = plan.config.preview?.devCommand?.trim();
    if (!devCommand) {
      return FactoryPreviewSchema.parse({
        status: "unavailable",
        source: "local-host",
        url: null,
        note: `Staging（${env.name}）未探测到本地启动命令`,
        updatedAt: this.now(),
      });
    }
    try {
      const deployed = await this.localRuntime.syncLocalPreview(leaseKey, options.cwd, plan, options.extraEnv);
      return FactoryPreviewSchema.parse({
        status: "ready",
        source: "local-host",
        url: deployed.previewUrl,
        note: `Staging（${env.name}）已发布就绪`,
        updatedAt: this.now(),
      });
    } catch (error) {
      return FactoryPreviewSchema.parse({
        status: "failed",
        source: "local-host",
        url: null,
        note: `Staging（${env.name}）发布失败：${errorMessage(error).slice(0, 260)}`,
        updatedAt: this.now(),
      });
    }
  }

  restorePreviewLease(runId: string, key: string, preview: FactoryPreview, env?: FactoryDockerEnv | null): void {
    const lease = preview.remoteLease;
    if (!lease || preview.source !== "remote-docker" || preview.status === "unavailable" || this.remoteLeases.has(key) ||
        !env || env.role !== "preview" || env.mode !== "ssh" || !env.sshHost.trim() ||
        lease.binding !== previewBinding(runId, key, env, lease.composeFile, lease.marker)) return;
    this.remoteLeases.set(key, {
      marker: lease.marker, settings: toRemoteDockerSettings(env),
      env: FactoryPreviewEnvSchema.parse({ target: "remote-docker", status: preview.status, composeFile: lease.composeFile }),
    });
    this.trackPreviewLeaseKey(runId, key);
  }

  async releaseRunPreview(runId: string, expectedKeys: string[] = []): Promise<void> {
    const keys = new Set<string>([runId]);
    const tracked = this.runPreviewLeaseKeys.get(runId);
    if (tracked) {
      for (const key of tracked) keys.add(key);
    }
    const previewPrefix = `p-${createHash("sha256").update(runId).digest("hex").slice(0, 8)}-`;
    for (const [key, lease] of this.remoteLeases) {
      if (lease.marker) continue;
      if (key === runId || key.startsWith(`${runId}--`) || key.startsWith(previewPrefix)) {
        keys.add(key);
        this.trackPreviewLeaseKey(runId, key);
      }
    }
    const known = this.runPreviewLeaseKeys.get(runId);
    const errors = [...new Set(expectedKeys)].filter((key) => !known?.has(key))
      .map((key) => `无法确认已记录 Preview 的宿主租约：${key}`);
    const attempts = [...keys].flatMap((key) => {
      const local = async () => { await this.localRuntime.stopPreviewAndWait(key); };
      const remoteLease = this.remoteLeases.get(key);
      if (!remoteLease || (remoteLease.marker && !known?.has(key))) return [{ key, target: "本地", release: local }];
      const remote = async () => {
        await this.remoteDocker.release(remoteLease.settings, { id: key, previewEnv: remoteLease.env, previewMarker: remoteLease.marker });
        if (this.remoteLeases.get(key) === remoteLease) this.remoteLeases.delete(key);
      };
      return [{ key, target: "本地", release: local }, { key, target: "远端", release: remote }];
    });
    const results = await Promise.allSettled(attempts.map(({ release }) => release()));
    for (const [index, result] of results.entries()) {
      if (result.status === "rejected") {
        const { key, target } = attempts[index]!;
        errors.push(`${key}（${target}）：${errorMessage(result.reason)}`);
      }
    }
    if (errors.length) throw new Error(errors.join("；"));
    await this.localRuntime.reports.removeRunReports(runId);
    this.runPreviewLeaseKeys.delete(runId);
  }

  async probeDockerEnvironment(rawEnv: FactoryDockerEnv): Promise<FactoryDockerProbeResult> {
    const env = FactoryDockerEnvSchema.parse(rawEnv);
    const startedAt = Date.now();
    const target = env.mode === "local" ? "local-docker" : env.sshHost.trim();
    if (env.mode === "ssh") {
      if (!target) {
        return FactoryDockerProbeResultSchema.parse({
          ok: false,
          envId: env.id,
          mode: env.mode,
          target: "",
          dockerVersion: null,
          composeVersion: null,
          durationMs: 0,
          message: "请先填写 SSH Host 别名或 user@host",
          checkedAt: this.now(),
        });
      }
      if (target.startsWith("-") || !SAFE_SSH_HOST_RE.test(target)) {
        return FactoryDockerProbeResultSchema.parse({
          ok: false,
          envId: env.id,
          mode: env.mode,
          target,
          dockerVersion: null,
          composeVersion: null,
          durationMs: 0,
          message: "SSH Host 格式无效（不允许以 - 开头或包含空格）",
          checkedAt: this.now(),
        });
      }
    }

    try {
      let dockerVersion: string | null = null;
      let composeVersion: string | null = null;
      if (env.mode === "local") {
        const dockerRes = await this.execImpl(
          "docker",
          ["version", "--format", "{{.Server.Version}}"],
          { timeout: 15_000 },
        );
        dockerVersion = dockerRes.stdout.trim().split(/\r?\n/)[0]?.trim() || null;
        try {
          const composeRes = await this.execImpl(
            "docker",
            ["compose", "version", "--short"],
            { timeout: 10_000 },
          );
          composeVersion = composeRes.stdout.trim().split(/\r?\n/)[0]?.trim() || null;
        } catch {
          composeVersion = null;
        }
      } else {
        const res = await this.execImpl(
          "ssh",
          [
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=10",
            "--",
            target,
            "docker version --format '{{.Server.Version}}' && (docker compose version --short 2>/dev/null || true)",
          ],
          { timeout: 15_000 },
        );
        const parsed = parseDockerProbeVersions(res.stdout);
        dockerVersion = parsed.dockerVersion;
        composeVersion = parsed.composeVersion;
      }
      const warnings: string[] = [];
      const summaryParts = [
        dockerVersion ? `Docker ${dockerVersion}` : "Docker 可用",
        composeVersion ? `Compose ${composeVersion}` : null,
      ].filter((part): part is string => Boolean(part));

      if (env.networkName.trim()) {
        try {
          const network = normalizeDockerNetworkName(env.networkName);
          if (env.mode === "local") {
            try {
              await this.execImpl("docker", ["network", "inspect", network], { timeout: 10_000 });
              summaryParts.push(`网络 ${network}`);
            } catch {
              warnings.push(`本机 Docker 外部网络 "${network}" 不存在，请先执行：docker network create ${network}`);
            }
          } else {
            try {
              await this.execImpl(
                "ssh",
                [
                  "-o",
                  "BatchMode=yes",
                  "-o",
                  "ConnectTimeout=10",
                  "--",
                  target,
                  `docker network inspect '${network}' >/dev/null 2>&1`,
                ],
                { timeout: 10_000 },
              );
              summaryParts.push(`网络 ${network}`);
            } catch {
              warnings.push(`远端 Docker 外部网络 "${network}" 不存在，请在宿主机执行：docker network create ${network}`);
            }
          }
        } catch (error) {
          warnings.push(errorMessage(error));
        }
      }

      if (env.mode === "ssh" && env.previewDomain.trim()) {
        let sshDestination = target;
        let fallbackHost = target;
        try {
          const parsedTarget = parseRemoteDockerTarget(target);
          sshDestination = parsedTarget.sshDestination;
          fallbackHost = parsedTarget.hostname;
        } catch {}
        let resolvedHost = fallbackHost;
        try {
          const sshCfg = await this.execImpl("ssh", ["-G", "--", sshDestination], { timeout: 5_000 });
          resolvedHost = parseSshConfigHostname(sshCfg.stdout) ?? fallbackHost;
        } catch {}
        const dnsProbe = await probeWildcardDomain({
          domain: env.previewDomain,
          expectedHost: resolvedHost,
          lookup: this.lookupImpl,
        });
        if (dnsProbe.summary) {
          summaryParts.push(dnsProbe.summary);
        }
        warnings.push(...dnsProbe.warnings);
      }

      const durationMs = Math.max(0, Date.now() - startedAt);
      const baseMessage = `连通成功 · ${summaryParts.join(" · ")}`;
      const message = warnings.length > 0 ? `${baseMessage} · 告警：${warnings.join("；")}` : baseMessage;
      return FactoryDockerProbeResultSchema.parse({
        ok: true,
        envId: env.id,
        mode: env.mode,
        target,
        dockerVersion,
        composeVersion,
        durationMs,
        message,
        warnings,
        checkedAt: this.now(),
      });
    } catch (error) {
      const durationMs = Math.max(0, Date.now() - startedAt);
      return FactoryDockerProbeResultSchema.parse({
        ok: false,
        envId: env.id,
        mode: env.mode,
        target,
        dockerVersion: null,
        composeVersion: null,
        durationMs,
        message: `连通失败：${errorMessage(error).slice(0, 220)}`,
        checkedAt: this.now(),
      });
    }
  }

  async collectWorktreeDiff(options: WorktreeDiffOptions): Promise<FactoryDiff> {
    return collectWorktreeDiff(options);
  }

  async collectWorktreeFingerprint(options: WorktreeFingerprintOptions): Promise<string> {
    return collectWorktreeFingerprint(options);
  }

  async close(): Promise<void> {
    this.remoteLeases.clear();
    this.runPreviewLeaseKeys.clear();
    await this.localRuntime.close();
  }
}

let defaultManager: HostChecksManager | null = null;

function getDefaultManager(): HostChecksManager {
  if (!defaultManager) {
    defaultManager = new HostChecksManager();
  }
  return defaultManager;
}

export async function syncHybridPreview(
  options: HybridPreviewOptions,
  manager?: HostChecksManager,
): Promise<FactoryPreview> {
  return (manager ?? getDefaultManager()).syncHybridPreview(options);
}

export async function releaseRunPreview(
  runId: string,
  manager?: HostChecksManager,
): Promise<void> {
  if (manager) {
    await manager.releaseRunPreview(runId);
    return;
  }
  if (!defaultManager) return;
  await defaultManager.releaseRunPreview(runId);
}

export async function close(manager?: HostChecksManager): Promise<void> {
  if (manager) {
    await manager.close();
    return;
  }
  if (!defaultManager) return;
  const active = defaultManager;
  defaultManager = null;
  await active.close();
}
