import type { PluginHookEvents } from "@getpaseo/plugin/server";
import { isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { redactSecrets } from "../next-prompt/predictor";

export type Permission = PluginHookEvents["agent.permission.before"]["request"];

export type Operation =
  | { kind: "tabs" | "providers" }
  | { kind: "models"; provider: string }
  | { kind: "inspect" | "test"; command: string; outsideSandbox: boolean; path?: string }
  | { kind: "push"; command: string; branch: string; outsideSandbox: boolean }
  | { kind: "pr"; command: string; branch: string; base: string; repo?: string; outsideSandbox: boolean }
  | { kind: "command"; command: string; outsideSandbox: boolean; cwd?: string }
  | (FileTargets & {
      kind: "tool"; toolName: string; mcp?: { server: string; tool: string };
      args: Record<string, unknown>; title?: string; detailType?: string;
    });

const tokenMetric = /\btokens?\b(?=[ \t]*(?:与[ \t]*速度|增量|计数|用量|消耗|吞吐量?|速度|速率|统计|计量|总数|数量|每秒|耗时|延迟|(?:count|usage|throughput|latency|rate|delta|per second)\b|\/s\b))/gi;
const credentialToken = /(?:access|refresh|session|auth|github|gitlab|api|private|oauth|personal|gh|\b[a-z0-9]+_)[ _-]*tokens?\b|--tokens?\b|(?:访问|认证|登录|授权|刷新|会话)\s*tokens?\b|\btokens?\b["']?\s*[:：=]/i;

const SECRET_FILE_OR_STORE = /(?:^|[/\s"'`])(?:\.env(?:\.[^/\\\s"']*)?|id_rsa|id_ed25519|\.ssh\/id_[^/\s"'`]+|\.aws\/credentials|\.gnupg|\.netrc|\.npmrc)(?:$|[/\s"'`])|\.(?:pem|p12|pfx|kdbx)\b|\bsecurity\s+find-(?:generic|internet)-password\b/i;
const INLINE_CREDENTIAL = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/?#@]+@(?=[^\s/?#@])|\b(?:cookie|authorization|private[_ -]?key|password|passphrase|token|secret|api[_ -]?key)\s*[:=]\s*['"]?[^\s,'"]{4,}/i;
const CONTROL_OR_ENVELOPE = /\{\{secret:|paseo_secret_|<paseo-message\b|<agent-response>|[\u200b-\u200f\ufeff\u0000-\u0008\u000b-\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/i;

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

export function sensitive(text: string, prose = true): boolean {
  const labels = prose ? text.replace(tokenMetric, "unit") : text;
  return containsCredential(text) || credentialToken.test(text) ||
    /(?:^|[^\w.-])(?:tokens?|bearer|passwd|secrets?\.(?:ts|json|txt)|\.env|\.ssh|\.netrc|\.npmrc|\.gnupg|\.kube|\.aws)(?:[^\w-]|$)|\.(?:key|pem)\b|[a-zA-Z0-9+_=-]{48,}/i.test(labels) ||
    /(?:^|[/\s"'\\])\.env(?:\.|$|[\s"'])/i.test(text) ||
    CONTROL_OR_ENVELOPE.test(text) ||
    SECRET_FILE_OR_STORE.test(text);
}

export function onceActions(request: Permission) {
  const actions = request.actions;
  if (!actions || actions.some((a) => a.intent || (a.variant === "danger" && a.behavior === "allow") ||
      Object.keys(a).some((k) => !["id", "label", "behavior", "variant", "intent"].includes(k))) ||
      new Set(actions.map((a) => a.id)).size !== actions.length) return null;
  function once(behavior: "allow" | "deny") {
    const options = actions?.filter((action) => action.behavior === behavior) ?? [];
    const verb = behavior === "allow" ? "(?:allow|accept|approve)" : "(?:deny|reject|decline)";
    const single = options.filter(({ id, label }) =>
      new RegExp("^" + verb + "(?: once| this time)?$", "i").test(label) &&
      (new RegExp("^" + verb + "[-_ ]?once$", "i").test(id) ||
        new RegExp("^" + verb + "$", "i").test(id)));
    return single.length === 1 ? single[0].id : null;
  }
  const allow = once("allow");
  const deny = once("deny");
  return allow && deny ? { allow, deny } : null;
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

function localPath(path: string, directory: boolean) {
  return path.split("/").every((part) => /^[\w][\w.-]*$/.test(part) && !part.includes("..") &&
    !/node_modules|credential|password|private|keychain|auth\.json/i.test(part)) &&
    (directory || /\.(?:[cm]?[jt]sx?|py|rs|go|md|css|html|java|vue|txt|json)$/i.test(path));
}

const BLOCKED_TOOLS = /^(?:paseo_secret_|.*respond_to_permission$|bitwarden\.)/i;

export type OperationReject =
  | "invalid_request"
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
  const titleLimit = stageReview ? 6000 : 2000;
  if (request.provider !== "antigravity" || request.kind !== "tool" || !request.id ||
      /^permission:[a-f0-9-]{36}:/i.test(request.id)) return { reject: "invalid_request" };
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

export function localOperation(command: string, outsideSandbox: boolean): Extract<Operation, { kind: "inspect" | "test" }> | undefined {
  if (/[\n\r]/.test(command)) return;
  if (/^(?:pwd|ls(?: -[alh]{1,3})?|(?:node|npm|git|tsc|rg|python3) --version|git (?:status(?: --short --branch| --short| -sb| --porcelain(?:=v1)?| -s)?|branch(?: --show-current| --list)?|rev-parse (?:HEAD|--show-toplevel|--abbrev-ref HEAD)|ls-files|show --stat HEAD|diff(?: --(?:stat|name-only|name-status|cached|staged|check|no-ext-diff|no-color|numstat)){0,4}|log --oneline(?: -[1-9]\d?| --max-count=[1-9]\d?)?))$/.test(command)) {
    return { kind: "inspect", command, outsideSandbox };
  }
  const read = /^(?:ls(?: -[alh]{1,3})?|cat|wc -[lc]|(?:head|tail)(?: -n [1-9]\d?)?|rg(?: -n)? -F [\w.]+|git diff(?: --(?:stat|cached|check))? --) ([\w][\w./-]{0,199})$/.exec(command);
  if (read && localPath(read[1], command.startsWith("ls "))) {
    return { kind: "inspect", command, path: read[1], outsideSandbox };
  }
  if (/^(?:npm (?:test|run (?:test|typecheck|check|lint|build))|node --test|(?:pnpm|yarn) (?:run )?(?:test|typecheck|check|lint|build)|tsc --noEmit|python3 -m (?:pytest|unittest)|go test \.\/\.\.\.|cargo (?:test|check))$/.test(command)) {
    return { kind: "test", command, outsideSandbox };
  }
  const test = /^(?:node --test|python3 -m pytest) ([\w][\w./-]{0,199})$/.exec(command);
  if (test && localPath(test[1], false) && /(?:\.test\.[cm]?[jt]s|(?:^|\/)test_\w+\.py)$/.test(test[1])) {
    return { kind: "test", command, path: test[1], outsideSandbox };
  }
}

export function operationFor(request: Permission, cwd: string, stageReview = false): Operation | null {
  const result = classifyOperation(request, cwd, stageReview);
  return "operation" in result ? result.operation : null;
}

function safeToolData(value: unknown, stageReview = false) {
  const check = stageReview ? factorySensitive : sensitive;
  const maxBytes = stageReview ? 24_000 : 6000;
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

function toolOperation(request: Permission, cwd: string, stageReview = false): Operation | null {
  const mcpWrapper = z.strictObject({
    ServerName: z.string().min(1),
    ToolName: z.string().min(1),
    Arguments: z.record(z.string(), z.unknown()).optional(),
  }).safeParse(request.input).data;

  const mcp = "mcp" in request && request.mcp && typeof request.mcp === "object"
    ? (request.mcp as { server?: unknown; tool?: unknown })
    : undefined;
  const serverName = typeof mcp?.server === "string" ? mcp.server : mcpWrapper?.ServerName;
  const toolName = typeof mcp?.tool === "string" ? mcp.tool : mcpWrapper?.ToolName ?? request.name;

  if (!mcpWrapper && request.input && ("ToolName" in request.input || "ServerName" in request.input)) return null;
  if (mcp && (!serverName || !toolName || (request.name !== "call_mcp_tool" && request.name !== serverName + "." + toolName))) return null;
  if (sensitive(toolName) || (serverName && sensitive(serverName))) return null;
  if (serverName?.toLowerCase() === "bitwarden" || BLOCKED_TOOLS.test(toolName)) return null;
  if (mcpWrapper && (mcpWrapper.ServerName !== serverName || mcpWrapper.ToolName !== toolName ||
      (request.name !== "call_mcp_tool" && request.name !== serverName + "." + toolName))) return null;
  if (request.name === "call_mcp_tool" && !mcpWrapper && !mcp) return null;
  if (["list_providers", "list_models", "browser_list_tabs"].includes(toolName) && serverName !== "paseo") return null;

  const rawArgs = mcpWrapper ? (mcpWrapper.Arguments ?? {}) : (request.input ?? {});
  const detail = request.detail;
  if (!safeToolData(rawArgs, stageReview) || (detail && !safeToolData(detail, stageReview))) return null;
  const paths = verifiedTargets(rawArgs, detail, cwd, !serverName && readOnlyFileTool(request.name, detail?.type), stageReview);
  if (!paths) return null;
  if (detail?.type === "unknown" &&
      (detail.output != null || !isDeepStrictEqual(detail.input, rawArgs))) return null;

  if (serverName === "paseo" && (request.name === "paseo." + toolName || request.name === "call_mcp_tool")) {
    if (["list_models", "list_providers", "browser_list_tabs"].includes(toolName) &&
        (Object.keys(paths).length || (detail && detail.type !== "unknown"))) return null;
    if (toolName === "list_models") {
      const models = z.strictObject({ provider: z.enum(["codex", "antigravity", "claude"]) }).safeParse(rawArgs).data;
      return models ? { kind: "models", provider: models.provider } : null;
    }
    if (["browser_list_tabs", "list_providers"].includes(toolName) && !z.strictObject({}).safeParse(rawArgs).success) return null;
    if (toolName === "browser_list_tabs") return { kind: "tabs" };
    if (toolName === "list_providers") return { kind: "providers" };
  }

  return {
    kind: "tool",
    toolName: request.name,
    ...(serverName ? { mcp: { server: serverName, tool: toolName } } : {}),
    args: rawArgs,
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
