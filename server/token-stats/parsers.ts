import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, parse, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createZstdDecompress } from "node:zlib";
import type { DiscoveredLogRoot, ParsedTokenCall, TokenRootCoverage, TokenSource } from "../../shared/token-stats";
import { validStart } from "../live-speed/buckets";

type Obj = Record<string, unknown>;
type Env = Readonly<Record<string, string | undefined>>;

export type NativeLogSource = "codex" | "pi" | "omp";
export type NativeLogCall = ParsedTokenCall & { source: NativeLogSource; cwd: string };
export type NativeLogRoot = Pick<DiscoveredLogRoot, "path"> & { source: NativeLogSource };
export interface ParserState {
  sessionId: string;
  parentSessionId: string | null;
  cwd: string;
  model: string | null;
  effort?: string | null;
  inputAt: number | null;
  lastTotal: string | null;
  lastCountTotal?: string | null;
  pendingRecord: boolean;
  open: NativeLogCall | null;
  openInputAt: number | null;
}
type CallSink = (call: NativeLogCall, previous: NativeLogCall | null) => void;

export interface TokenParserState extends ParserState {
  source: TokenSource;
}

interface LineResult {
  state: TokenParserState;
  call?: ParsedTokenCall;
  previous?: ParsedTokenCall;
}

function obj(value: unknown): Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Obj : {};
}

function json(line: string): Obj {
  try {
    return obj(JSON.parse(line));
  } catch {
    return {};
  }
}

function str(value: unknown, max = 256): string | null {
  return typeof value === "string" ? value.trim().slice(0, max) || null : null;
}

function count(value: unknown): number {
  return Math.min(Number.MAX_SAFE_INTEGER, nativeCount(value));
}

function nativeCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function nativeStamp(value: unknown): number | null {
  const at = typeof value === "string" ? Date.parse(value) : value;
  return typeof at === "number" && Number.isFinite(at) && at >= 0 ? at : null;
}

function stamp(value: unknown): number | null {
  const at = nativeStamp(value);
  return at !== null && at <= 8.64e15 ? Math.trunc(at) : null;
}

function keyOf(parts: readonly unknown[], length = 32): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, length);
}

function nativeRoots(env: Env, home: string, live: boolean): Array<NativeLogRoot & { archived: boolean }> {
  const codex = env.CODEX_HOME || join(home, ".codex");
  const pi = join(home, ".pi", "agent", "sessions");
  const omp = join(home, ".omp", "agent", "sessions");
  const override = env.PI_CODING_AGENT_SESSION_DIR;
  const agent = env.PI_CODING_AGENT_DIR;
  return [
    { source: "codex", path: join(codex, "sessions"), archived: false },
    { source: "codex", path: join(codex, "archived_sessions"), archived: true },
    { source: "pi", path: override || (agent ? join(agent, "sessions") : pi), archived: false },
    ...(live ? [
      { source: "pi" as const, path: pi, archived: false },
      { source: "omp" as const, path: override || join(agent || join(home, env.PI_CONFIG_DIR || ".omp", "agent"), "sessions"), archived: false },
    ] : []),
    { source: "omp", path: omp, archived: false },
  ];
}

export function defaultNativeLogRoots(home = homedir(), env: Env = process.env): NativeLogRoot[] {
  const seen = new Set<string>();
  return nativeRoots(env, home, true).flatMap(({ source, path }) => {
    const normalized = resolve(path);
    if (seen.has(normalized)) return [];
    seen.add(normalized);
    return [{ source, path }];
  });
}

export function discoverTokenLogRoots(env: Env = process.env, homeDir = homedir()): DiscoveredLogRoot[] {
  const agy = resolve(env.ANTIGRAVITY_HOME || join(homeDir, ".gemini", "antigravity-cli"));
  const claude = env.CLAUDE_CONFIG_DIR || join(homeDir, ".claude");
  const opencode = env.OPENCODE_DATA_DIR || join(homeDir, ".local", "share", "opencode");
  return uniqueRoots([
    { source: "antigravity", path: basename(agy) === "brain" ? agy : join(agy, "brain"), archived: false },
    ...(env.ANTIGRAVITY_HOME ? [] : [
      { source: "antigravity" as const, path: join(homeDir, ".gemini", "antigravity", "brain"), archived: false },
    ]),
    ...nativeRoots(env, homeDir, false),
    { source: "claude", path: join(claude, "projects"), archived: false },
    { source: "claude", path: join(homeDir, ".config", "claude", "projects"), archived: false },
    { source: "opencode", path: opencode, archived: false },
  ]);
}

function uniqueRoots(roots: readonly DiscoveredLogRoot[]): DiscoveredLogRoot[] {
  const seen = new Set<string>();
  return roots.flatMap((root) => {
    const path = resolve(root.path);
    const key = root.source + ":" + path;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ ...root, path }];
  });
}

export function createTokenParserState(source: TokenSource, path: string): TokenParserState {
  const base = basename(path);
  const name = base.endsWith(".jsonl.zst") ? base.slice(0, -10) : basename(path, ".jsonl");
  let sessionId = name;
  let parentSessionId: string | null = null;
  if (source === "antigravity") {
    sessionId = basename(dirname(dirname(dirname(path))));
  } else if (source === "codex") {
    sessionId = name.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i)?.[0] ?? name;
  } else if (source === "pi" || source === "omp") {
    const separator = name.indexOf("_");
    if (separator > 0 && separator < name.length - 1) sessionId = name.slice(separator + 1);
  } else if (basename(dirname(path)) === "subagents") {
    parentSessionId = basename(dirname(dirname(path)), ".jsonl").slice(0, 256);
  }
  sessionId = sessionId.slice(0, 256);
  return {
    source, sessionId, parentSessionId,
    cwd: "", model: null, inputAt: null, lastTotal: null, lastCountTotal: null, pendingRecord: false,
    open: null, openInputAt: null,
  };
}

function callInfo(state: TokenParserState) {
  return {
    source: state.source,
    sessionId: state.sessionId,
    parentSessionId: state.parentSessionId,
    cwd: state.cwd || null,
    model: state.model,
    ...(state.effort ? { effort: state.effort } : {}),
    ...(state.parentSessionId ? { isSubagent: true } : {}),
  };
}

const AGY_SENDER_UUID_RE = /sender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

function extractAntigravityParentFromHead(head: string, sessionId: string): string | null {
  if (!/"type"\s*:\s*"SYSTEM_MESSAGE"/.test(head)) return null;
  const match = AGY_SENDER_UUID_RE.exec(head);
  const parent = match?.[1]?.toLowerCase() ?? null;
  return parent && parent !== sessionId.toLowerCase() ? parent : null;
}

export function parseAntigravityLine(line: string, state: TokenParserState): LineResult {
  const row = json(line);
  if (row.type === "SYSTEM_MESSAGE" && !state.parentSessionId) {
    const content = str(row.content, 4096);
    if (content) {
      const match = AGY_SENDER_UUID_RE.exec(content);
      const parent = match?.[1]?.toLowerCase() ?? null;
      if (parent && parent !== state.sessionId.toLowerCase()) {
        return { state: { ...state, parentSessionId: parent } };
      }
    }
    return { state };
  }
  const at = stamp(row.created_at);
  if (row.type !== "PLANNER_RESPONSE" || row.status !== "DONE" || at === null) return { state };
  const input = count(row.input_tokens);
  const cacheRead = count(row.cache_read_tokens);
  const output = count(row.output_tokens);
  if (!input && !cacheRead && !output) return { state };
  const step = typeof row.step_index === "number" && Number.isSafeInteger(row.step_index)
    ? row.step_index
    : str(row.step_index, 64);
  return {
    state,
    call: {
      ...callInfo(state),
      key: `agy:${state.sessionId}:${step ?? `${at}:${output}:${input}:${cacheRead}`}`,
      model: str(row.model, 240),
      cwd: str(row.cwd, 4096) ?? (state.cwd || null),
      at, start: null, input, cacheRead, output, cacheWrite: 0, reasoning: 0,
    },
  };
}

function emitCall(
  state: ParserState,
  candidate: NativeLogCall,
  start: number | null,
  onCall: CallSink,
): void {
  const previous = state.open?.key === candidate.key ? state.open : null;
  let next = candidate;
  if (previous) {
    const mergedAt = Math.max(previous.at, candidate.at);
    next = {
      ...previous,
      at: mergedAt,
      start: validStart(state.openInputAt, mergedAt),
      output: Math.max(previous.output, candidate.output),
      reasoning: Math.max(previous.reasoning, candidate.reasoning),
      model: candidate.model ?? previous.model,
      ...((candidate.effort ?? previous.effort) ? { effort: candidate.effort ?? previous.effort } : {}),
    };
  } else {
    state.openInputAt = start;
  }
  state.open = next;
  onCall(next, previous);
}

function isEmptyObj(value: Obj): boolean {
  for (const _ in value) return false;
  return true;
}

export function parseCodexLine(line: string, state: ParserState, onCall: CallSink): void {
  if (!line.includes('"type"') || !/"type"\s*:\s*"(?:session_meta|turn_context|event_msg|response_item|token_usage_record)"/.test(line)) return;
  const row = json(line);
  const at = nativeStamp(row.timestamp);
  const payload = obj(row.payload);

  if (row.type === "session_meta" || row.type === "turn_context") {
    state.cwd = str(payload.cwd, 4096) ?? state.cwd;
    if (row.type === "session_meta") {
      const id = str(payload.id);
      if (id) state.sessionId = id;
      const spawn = obj(obj(obj(payload.source).subagent).thread_spawn);
      const metaSessionId = str(payload.session_id);
      const parent =
        str(payload.parent_thread_id) ??
        str(spawn.parent_thread_id) ??
        (metaSessionId && metaSessionId !== state.sessionId ? metaSessionId : null);
      if (parent && parent !== state.sessionId) state.parentSessionId = parent;
    } else {
      state.model = str(payload.model, 240) ?? state.model;
      const effort = str(
        payload.effort ??
          payload.reasoning_effort ??
          obj(obj(payload.collaboration_mode).settings).reasoning_effort,
        64,
      );
      if (effort) state.effort = effort;
    }
    return;
  }

  if (
    (row.type === "event_msg" && (payload.type === "user_message" || payload.type === "task_started")) ||
    (row.type === "response_item" &&
      (payload.type === "function_call_output" ||
        payload.type === "custom_tool_call_output" ||
        (payload.type === "message" && payload.role === "user")))
  ) {
    if (at !== null) state.inputAt = at;
    return;
  }

  const isRecord = row.type === "token_usage_record";
  if ((!isRecord && (row.type !== "event_msg" || payload.type !== "token_count")) || at === null) {
    return;
  }

  const info = obj(payload.info);
  const usage = obj(isRecord ? payload.usage : info.last_token_usage);
  const total = obj(isRecord ? payload.thread_token_usage : info.total_token_usage);
  if (isEmptyObj(usage) || isEmptyObj(total)) return;

  const cumulative = `[${nativeCount(total.input_tokens)},${nativeCount(total.cached_input_tokens)},${nativeCount(total.cache_write_input_tokens)},${nativeCount(total.output_tokens)},${nativeCount(total.reasoning_output_tokens)},${nativeCount(total.total_tokens)}]`;

  const cached = nativeCount(usage.cached_input_tokens);
  const written = nativeCount(usage.cache_write_input_tokens);
  const input = Math.max(0, nativeCount(usage.input_tokens) - cached - written);
  const output = nativeCount(usage.output_tokens);
  const reasoning = Math.min(output, nativeCount(usage.reasoning_output_tokens));

  if (!isRecord && state.pendingRecord && state.open) {
    const sameUsage =
      input === state.open.input &&
      cached === state.open.cacheRead &&
      written === state.open.cacheWrite &&
      output === state.open.output &&
      reasoning === state.open.reasoning;
    if (cumulative === state.lastTotal || sameUsage) {
      state.lastCountTotal = cumulative;
      emitCall(state, { ...state.open, at }, state.openInputAt, onCall);
      state.pendingRecord = false;
      return;
    }
  }

  if (state.lastTotal === cumulative || (!isRecord && state.lastCountTotal === cumulative)) return;
  state.lastTotal = cumulative;
  if (!isRecord) state.lastCountTotal = cumulative;

  const threadId = isRecord ? str(payload.thread_id) : null;
  if (threadId) state.sessionId = threadId;
  if (!input && !cached && !written && !output) return;

  const responseId = str(payload.response_id, 1024);
  const key = keyOf(
    isRecord && responseId ? ["codex", responseId] : ["codex", state.sessionId, at, cumulative], 16,
  );
  const call: NativeLogCall = {
    key, source: "codex", sessionId: state.sessionId, parentSessionId: state.parentSessionId,
    cwd: state.cwd, model: state.model,
    ...(state.effort ? { effort: state.effort } : {}),
    start: validStart(state.inputAt, at), at,
    input, cacheRead: cached, cacheWrite: written, output, reasoning,
  };
  emitCall(state, call, state.inputAt, onCall);
  state.inputAt = null;
  state.pendingRecord = isRecord;
}

export function parseCodexHistoryLine(line: string, state: TokenParserState): LineResult {
  const next = { ...state };
  const result: LineResult = { state: next };
  parseCodexLine(line, next, (call, previous) => {
    result.call = { ...call, ...callInfo(next) };
    if (previous) result.previous = {
      ...previous,
      cwd: previous.cwd || null,
      ...(previous.parentSessionId ? { isSubagent: true } : {}),
    };
  });
  return result;
}

function piCall(
  row: Obj, source: TokenSource, state: ParserState, history: boolean,
): Omit<NativeLogCall, "source"> | undefined {
  if (row.type === "session") {
    const id = str(row.id);
    if (id) {
      state.sessionId = id;
    }
    state.cwd = str(row.cwd, 4096) ?? state.cwd;
    return;
  }
  if (row.type === "model_change") {
    state.model = str(row.modelId, 240) ?? state.model;
    return;
  }

  const readStamp = history ? stamp : nativeStamp;
  const at = readStamp(row.timestamp);
  if (at === null) return;
  const message = obj(row.message);
  const assistant = row.type === "message" && message.role === "assistant";
  const tool = row.type === "message" && message.role === "toolResult";
  const summary = row.type === "compaction" || row.type === "branch_summary";
  const modelUsage = row.type === "model_usage" && (!history || source === "omp");
  if (!assistant && !tool && !summary && !modelUsage) return;

  const usage = obj(assistant || tool ? message.usage : row.usage);
  const model = assistant
    ? str(message.responseModel, 240) ?? str(message.model, 240) ?? state.model
    : (history || !tool ? str(row.model, 240) : null) ?? state.model;
  if (assistant) state.model = model;
  const readCount = history ? count : nativeCount;
  const input = readCount(usage.input);
  const cacheWrite = readCount(usage.cacheWrite);
  const cacheRead = readCount(usage.cacheRead);
  const output = readCount(usage.output);
  if (!input && !cacheWrite && !cacheRead && !output) return;

  const type = tool ? "tool" : row.type;
  const response = str(message.responseId, 1024);
  let key: string;
  if (history) {
    const id = response ?? str(row.responseId, 1024) ?? str(message.id, 1024);
    key = id ? keyOf([source, tool ? "tool" : "response", id])
      : keyOf([source, state.sessionId, type, str(row.id), at, input, cacheRead, cacheWrite, output]);
  } else {
    const fallback = [str(row.id, 64) ?? "", str(row.timestamp, 64) ?? ""];
    key = keyOf(assistant && response ? [source, response]
      : assistant ? [source, ...fallback] : [source, type, ...fallback], 16);
  }

  const started = message.timestamp;
  const start = !assistant ? null : history ? stamp(started) : typeof started === "number" ? started : null;
  return {
    key, sessionId: state.sessionId, parentSessionId: null, cwd: state.cwd,
    model, at, input, cacheRead, cacheWrite, output, start: validStart(start, at),
    reasoning: Math.min(output, readCount(usage.reasoning)),
  };
}

export function parsePiLine(line: string, source: "pi" | "omp", state: ParserState, onCall: CallSink): void {
  if (!/"type"\s*:\s*"(?:session|message|compaction|branch_summary|model_change|model_usage)"/.test(line)) return;
  const call = piCall(json(line), source, state, false);
  if (call) emitCall(state, { ...call, source }, call.start, onCall);
}

export function parsePiHistoryLine(line: string, state: TokenParserState): LineResult {
  const row = json(line);
  const updatesState = row.type === "session" || row.type === "model_change" ||
    (row.type === "message" && obj(row.message).role === "assistant" && stamp(row.timestamp) !== null);
  const next = updatesState ? { ...state } : state;
  const call = piCall(row, state.source, next, true);
  return call ? { state: next, call: { ...call, ...callInfo(next), model: call.model } } : { state: next };
}

export function parseClaudeHistoryLine(line: string, state: TokenParserState): LineResult {
  const row = json(line);
  const at = stamp(row.timestamp);
  if (at === null) return { state };
  const cwd = str(row.cwd, 4096) ?? state.cwd;
  const sessionId = state.parentSessionId ? state.sessionId : str(row.sessionId) ?? state.sessionId;
  const next = { ...state, cwd, sessionId };
  if (row.type === "user" || row.type === "tool_result") {
    return { state: { ...next, inputAt: at } };
  }
  if (row.type !== "assistant") return { state: next };

  const message = obj(row.message);
  const usage = obj(message.usage);
  const input = count(usage.input_tokens);
  const cacheRead = count(usage.cache_read_input_tokens);
  const cacheWrite = count(usage.cache_creation_input_tokens);
  const output = count(usage.output_tokens);
  if (!input && !cacheRead && !cacheWrite && !output) return { state: next };

  const messageId = str(message.id, 1024);
  const requestId = str(row.requestId, 1024);
  const key = messageId || requestId
    ? keyOf(["claude", messageId, requestId])
    : keyOf(["claude", sessionId, str(row.uuid), at, input, cacheRead, cacheWrite, output]);
  return {
    state: next,
    call: {
      ...callInfo(next),
      key, model: str(message.model, 240), start: validStart(next.inputAt, at), at,
      input, cacheRead, cacheWrite, output, reasoning: 0,
    },
  };
}

const USAGE_FIELDS = [
  "input", "cacheRead", "cacheWrite", "output", "reasoning",
  "input_tokens", "cache_read_tokens", "cached_input_tokens", "cache_write_input_tokens",
  "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens",
  "reasoning_output_tokens", "total_tokens",
];
const OBJECT_FIELDS = new Map<string, Set<string>>([
  ["", new Set([
    "type", "status", "step_index", "model", "created_at", "timestamp", "cwd", "id", "modelId",
    "sessionId", "requestId", "responseId", "uuid", "payload", "message", "usage", ...USAGE_FIELDS,
  ])],
  ["payload", new Set([
    "type", "role", "id", "cwd", "source", "model", "effort", "reasoning_effort",
    "session_id", "parent_thread_id", "thread_id", "response_id", "info", "usage", "thread_token_usage",
  ])],
  ["payload.source", new Set(["subagent"])],
  ["payload.source.subagent", new Set(["thread_spawn"])],
  ["payload.source.subagent.thread_spawn", new Set(["parent_thread_id"])],
  ["payload.info", new Set(["last_token_usage", "total_token_usage"])],
  ["message", new Set(["role", "id", "responseId", "model", "responseModel", "timestamp", "usage"])],
  ...["usage", "message.usage", "payload.usage", "payload.thread_token_usage", "payload.info.last_token_usage", "payload.info.total_token_usage"]
    .map((path): [string, Set<string>] => [path, new Set(USAGE_FIELDS)]),
]);

interface Frame {
  path: string | null;
  array: boolean;
  phase: "first" | "key" | "colon" | "value" | "separator";
  field: string | null;
}

interface LineProjection {
  fields: Obj;
  stack: Frame[];
  root: "first" | "complete" | "invalid";
  token: {
    kind: "key" | "string" | "scalar";
    path: string | null;
    text: string;
    escaped: boolean;
    unicodeLeft: number;
    overflow: boolean;
  } | null;
}

function newProjection(): LineProjection {
  return { fields: {}, stack: [], root: "first", token: null };
}

function projectChunk(state: LineProjection, bytes: Buffer): void {
  function completeToken() {
    const token = state.token!;
    state.token = null;
    const frame = state.stack.at(-1)!;
    const raw = Buffer.from(token.text, "latin1").toString("utf8");
    try {
      if (token.kind === "key") {
        const key: string = token.overflow ? "" : JSON.parse('"' + raw + '"');
        frame.field = frame.path !== null && OBJECT_FIELDS.get(frame.path)?.has(key)
          ? (frame.path ? frame.path + "." + key : key)
          : null;
        frame.phase = "colon";
      } else if (token.kind === "scalar") {
        if (token.overflow || !/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(raw)) {
          state.root = "invalid";
        } else if (token.path !== null) {
          state.fields[token.path] = JSON.parse(raw);
        }
      } else if (token.path !== null && !token.overflow) {
        state.fields[token.path] = JSON.parse('"' + raw + '"');
      }
    } catch {
      state.root = "invalid";
    }
  }

  function begin(kind: NonNullable<LineProjection["token"]>["kind"], path: string | null) {
    state.token = { kind, path, text: "", escaped: false, unicodeLeft: 0, overflow: false };
  }

  function push(array: boolean, path: string | null) {
    if (state.stack.length >= 256) {
      state.root = "invalid";
      return;
    }
    state.stack.push({ array, path, phase: "first", field: null });
  }

  // latin1 preserves a one-to-one mapping of bytes, even across a split UTF-8 character.
  const text = bytes.toString("latin1");
  const stringSpecial = /["\\\x00-\x1f]/g;
  for (let i = 0; i < text.length && state.root !== "invalid"; i++) {
    const char = text[i]!;
    const token = state.token;
    if (token) {
      if (token.kind === "scalar" && /[ \t\r,\]}]/.test(char)) {
        completeToken();
        i--;
        continue;
      }
      if (token.kind !== "scalar") {
        if (token.unicodeLeft > 0) {
          if (!/[0-9a-f]/i.test(char)) state.root = "invalid";
          token.unicodeLeft--;
        } else if (token.escaped) {
          if (char === "u") token.unicodeLeft = 4;
          else if (!'"\\/bfnrt'.includes(char)) state.root = "invalid";
          token.escaped = false;
        } else if (char === '"') {
          completeToken();
          continue;
        } else if (char === "\\") {
          token.escaped = true;
        } else if (char.charCodeAt(0) < 32) {
          state.root = "invalid";
        } else if (token.path === null) {
          stringSpecial.lastIndex = i + 1;
          i = (stringSpecial.exec(text)?.index ?? text.length) - 1;
          continue;
        }
      }
      if (token.kind === "scalar" || token.path !== null) {
        const limit = token.kind === "string" ? 24_576 : 64;
        if (token.text.length < limit) token.text += char;
        else token.overflow = true;
      }
      continue;
    }

    if (char === " " || char === "\t" || char === "\r") continue;
    const frame = state.stack.at(-1);
    if (!frame) {
      if (state.root !== "first" || char !== "{") state.root = "invalid";
      else push(false, "");
      continue;
    }
    const close = frame.array ? "]" : "}";
    if (char === close && (frame.phase === "first" || frame.phase === "separator")) {
      state.stack.pop();
      if (state.stack.length === 0) state.root = "complete";
    } else if (frame.phase === "separator" && char === ",") {
      frame.phase = frame.array ? "value" : "key";
    } else if (!frame.array && (frame.phase === "first" || frame.phase === "key") && char === '"') {
      begin("key", frame.path);
    } else if (frame.phase === "colon" && char === ":") {
      frame.phase = "value";
    } else if (frame.phase === "value" || (frame.array && frame.phase === "first")) {
      const path = frame.field;
      frame.phase = "separator";
      frame.field = null;
      if (path !== null) delete state.fields[path];
      if (char === "{") push(false, path !== null && OBJECT_FIELDS.has(path) ? path : null);
      else if (char === "[") push(true, null);
      else if (char === '"') begin("string", path);
      else if (/[0-9tfn-]/.test(char)) {
        begin("scalar", path);
        state.token!.text = char;
      } else state.root = "invalid";
    } else {
      state.root = "invalid";
    }
  }
}

function projectedLine(projection: LineProjection): string | null {
  if (projection.root !== "complete") return null;
  const row: Obj = {};
  for (const [path, value] of Object.entries(projection.fields)) {
    const fields = path.split(".");
    const leaf = fields.pop()!;
    if (!OBJECT_FIELDS.get(fields.join("."))?.has(leaf)) continue;
    let object = row;
    for (const field of fields) {
      const child = obj(object[field]);
      object[field] = child;
      object = child;
    }
    object[leaf] = value;
  }
  return JSON.stringify(row);
}

export interface LogFile {
  path: string;
  source: TokenSource;
  fileId: string;
  size: number;
  mtimeMs: number;
}

export interface LogPosition extends LogFile {
  offset: number;
}

interface Cursor extends LogPosition {
  parserState: TokenParserState;
  partial: LineProjection | null;
}

type ScanError = { code?: string };

function errorLabel(error: unknown): string {
  const code = (error as ScanError | null)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,39}$/.test(code) ? code : "Read failed";
}

function fileIdentity(stat: Awaited<ReturnType<typeof lstat>>): string {
  return [stat.dev, stat.ino, stat.birthtimeMs].join(":");
}

export async function statLogFile(path: string, source: TokenSource): Promise<LogFile | null> {
  const stat = await lstat(path);
  if (!stat.isFile()) return null;
  let size = stat.size;
  let mtimeMs = stat.mtimeMs;
  if (source === "opencode" && path.endsWith(".db")) {
    const wal = await lstat(`${path}-wal`).catch(() => null);
    if (wal?.isFile()) {
      mtimeMs = Math.max(mtimeMs, wal.mtimeMs);
      size += wal.size;
    }
  }
  return { source, path, fileId: fileIdentity(stat), size, mtimeMs };
}

export function resetLogPosition(cursor: LogPosition, file: LogFile, history = false): boolean {
  return file.fileId !== cursor.fileId || file.size < cursor.offset ||
    (history && (file.size < cursor.size || (file.size === cursor.size && file.mtimeMs !== cursor.mtimeMs)));
}

function fileKey(file: LogFile): string {
  return file.source + ":" + file.fileId + (file.source === "codex" ? "" : ":" + file.path);
}

async function checkDirectory(path: string): Promise<boolean> {
  const base = parse(path).root;
  let dir = base;
  for (const name of relative(base, path).split(sep).filter(Boolean)) {
    dir = join(dir, name);
    if (!(await lstat(dir)).isDirectory()) return false;
  }
  return true;
}

function canDescend(source: TokenSource, parts: string[]): boolean {
  switch (source) {
    case "antigravity":
      return parts.length === 1 ||
        (parts.length === 2 && parts[1] === ".system_generated") ||
        (parts.length === 3 && parts[1] === ".system_generated" && parts[2] === "logs");
    case "claude":
      return parts.length <= 2 || (parts.length === 3 && parts[2] === "subagents");
    case "opencode":
      return false;
    default:
      return true;
  }
}

function matchingFile(source: TokenSource, parts: string[], compressed = false): boolean {
  const name = parts.at(-1)!;
  if (source === "opencode") {
    return parts.length === 1 && name === "opencode.db";
  }
  const jsonl = name.endsWith(".jsonl");
  const zst = compressed && source === "codex" && name.endsWith(".jsonl.zst");
  if (!jsonl && !zst) return false;
  switch (source) {
    case "antigravity":
      return parts.length === 4 && name === "transcript.jsonl";
    case "codex":
      return name.startsWith("rollout-");
    case "claude":
      return parts.length === 2 || (parts.length === 4 && parts[2] === "subagents");
    default:
      return true;
  }
}

async function readOpenCodeDatabase(filePath: string): Promise<ParsedTokenCall[]> {
  if (typeof DatabaseSync !== "function") return [];
  if (!(await checkDirectory(dirname(filePath)))) return [];
  const st = await lstat(filePath);
  if (!st.isFile() || st.isSymbolicLink()) return [];
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'message'").get();
    if (!table) return [];
    const hasSession = Boolean(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session'").get(),
    );
    const sql = hasSession
      ? "SELECT m.id, m.session_id, m.time_created, m.time_updated, m.data, s.directory, s.parent_id FROM message m LEFT JOIN session s ON s.id = m.session_id WHERE m.data LIKE '%tokens%'"
      : "SELECT m.id, m.session_id, m.time_created, m.time_updated, m.data, NULL AS directory, NULL AS parent_id FROM message m WHERE m.data LIKE '%tokens%'";
    const rows = db.prepare(sql).all() as Array<{
      id?: unknown;
      session_id?: unknown;
      time_created?: unknown;
      time_updated?: unknown;
      data?: unknown;
      directory?: unknown;
      parent_id?: unknown;
    }>;
    const result: ParsedTokenCall[] = [];
    for (const row of rows) {
      if (typeof row.data !== "string") continue;
      const data = json(row.data);
      const tokens = obj(data.tokens);
      if (Object.keys(tokens).length === 0) continue;
      const cache = obj(tokens.cache);
      const input = count(tokens.input);
      const cacheRead = count(cache.read);
      const cacheWrite = count(cache.write);
      const visibleOutput = count(tokens.output);
      const reasoning = count(tokens.reasoning);
      const output = visibleOutput + reasoning;
      if (!input && !cacheRead && !cacheWrite && !output) continue;

      const timeObj = obj(data.time);
      const at = stamp(timeObj.completed) ?? stamp(timeObj.created) ?? stamp(row.time_updated) ?? stamp(row.time_created);
      if (at === null) continue;
      const start = validStart(stamp(timeObj.created) ?? stamp(row.time_created), at);
      const sessionId = str(row.session_id) ?? "opencode";
      const parentSessionId = str(row.parent_id);
      const msgId = str(row.id, 1024);
      const key = msgId
        ? keyOf(["opencode", msgId])
        : keyOf(["opencode", sessionId, at, input, cacheRead, cacheWrite, output]);
      result.push({
        key,
        source: "opencode",
        sessionId,
        parentSessionId,
        model: str(data.modelID, 240),
        cwd: str(row.directory, 4096),
        start,
        at,
        input,
        cacheRead,
        cacheWrite,
        output,
        reasoning,
        ...(parentSessionId ? { isSubagent: true } : {}),
      });
    }
    return result;
  } finally {
    db.close();
  }
}

export async function scanLogRoot(
  root: DiscoveredLogRoot,
  { maxDepth = Infinity, cutoff = -Infinity, compressed = false } = {},
): Promise<{ coverage: TokenRootCoverage; files: LogFile[] }> {
  root = { ...root, path: resolve(root.path) };
  const coverage: TokenRootCoverage = { ...root, files: 0, error: null };
  const files: LogFile[] = [];
  const recordError = (error: unknown) => {
    const label = errorLabel(error);
    if (label !== "ENOENT") coverage.error ??= label;
  };
  const pending = [root.path];
  try {
    if (!(await checkDirectory(root.path))) {
      return { coverage: { ...coverage, error: "Directory required" }, files };
    }
  } catch (error) {
    recordError(error);
    return { coverage, files };
  }

  while (pending.length > 0) {
    const dir = pending.pop()!;
    try {
      if (!(await lstat(dir)).isDirectory()) continue;
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        const path = join(dir, entry.name);
        const parts = relative(root.path, path).split(sep);
        if (entry.isDirectory() && parts.length <= maxDepth && canDescend(root.source, parts)) pending.push(path);
        if (!entry.isFile() || !matchingFile(root.source, parts, compressed)) continue;
        try {
          const file = await statLogFile(path, root.source);
          if (file && file.mtimeMs >= cutoff) files.push(file);
        } catch (error) {
          recordError(error);
        }
      }
    } catch (error) {
      recordError(error);
    }
  }
  coverage.files = files.length;
  return { coverage, files };
}

const MAX_NATIVE_LINE_BYTES = 16 * 1024 * 1024;
const CODEX_FAST_LINE_LIMIT = 8 * 1024;

function fastProjectLine(source: TokenSource, buf: Buffer): string | null {
  if (source !== "codex") return buf.toString("utf8");
  if (
    buf.includes("token_count") ||
    buf.includes("token_usage_record") ||
    buf.includes("session_meta") ||
    buf.includes("turn_context")
  ) {
    return buf.toString("utf8");
  }
  const isEventBoundary = buf.includes("user_message") || buf.includes("task_started");
  const isResponseBoundary = !isEventBoundary && (
    buf.includes("function_call_output") ||
    buf.includes("custom_tool_call_output") ||
    (buf.includes('"message"') && buf.includes('"user"'))
  );
  if (!isEventBoundary && !isResponseBoundary) return null;
  if (buf.length <= CODEX_FAST_LINE_LIMIT) return buf.toString("utf8");
  const head = buf.subarray(0, 512).toString("utf8");
  const ts = /"timestamp"\s*:\s*"([^"]+)"/.exec(head)?.[1];
  if (ts) {
    if (isEventBoundary && /"type"\s*:\s*"event_msg"/.test(head)) {
      const pt = /"payload"\s*:\s*\{[^[{}]*"type"\s*:\s*"(user_message|task_started)"/.exec(head)?.[1];
      if (pt) return JSON.stringify({ type: "event_msg", timestamp: ts, payload: { type: pt } });
    }
    if (isResponseBoundary && /"type"\s*:\s*"response_item"/.test(head)) {
      const pt = /"payload"\s*:\s*\{[^[{}]*"type"\s*:\s*"([^"]+)"/.exec(head)?.[1];
      if (pt === "function_call_output" || pt === "custom_tool_call_output") {
        return JSON.stringify({ type: "response_item", timestamp: ts, payload: { type: pt } });
      }
      if (pt === "message" && /"payload"\s*:\s*\{[^[{}]*"role"\s*:\s*"user"/.test(head)) {
        return JSON.stringify({ type: "response_item", timestamp: ts, payload: { type: "message", role: "user" } });
      }
      if (pt) return null;
    }
  }
  return buf.toString("utf8");
}

export interface NativeLogPosition extends LogPosition {
  pending: Buffer[];
  pendingBytes: number;
}

export class LogScanner {
  read(cursor: Cursor, maxBytes: number, onLine: (line: string) => void): Promise<number> {
    if (cursor.path.endsWith(".zst")) {
      return this.readZstd(cursor, onLine);
    }
    const inspectAgyParent =
      cursor.source === "antigravity" && cursor.offset === 0 && !cursor.parserState.parentSessionId;
    let agyHead: string | null = inspectAgyParent ? "" : null;
    return this.readSegments(cursor, maxBytes, (bytes, newline, eof) => {
      if (agyHead !== null) {
        const remaining = 2_048 - agyHead.length;
        if (remaining > 0) agyHead += bytes.subarray(0, remaining).toString("utf8");
        if (newline || eof || agyHead.length >= 2_048) {
          const parent = extractAntigravityParentFromHead(agyHead, cursor.parserState.sessionId);
          if (parent) cursor.parserState.parentSessionId = parent;
          agyHead = null;
        }
      }
      cursor.partial ??= newProjection();
      projectChunk(cursor.partial, bytes);
      if (newline || eof) {
        const line = projectedLine(cursor.partial);
        if (newline || line !== null) cursor.partial = null;
        if (line !== null) onLine(line);
      }
    });
  }

  private async readZstd(cursor: Cursor, onLine: (line: string) => void): Promise<number> {
    if (typeof createZstdDecompress !== "function") {
      cursor.offset = cursor.size;
      cursor.partial = null;
      return 0;
    }
    if (!(await checkDirectory(dirname(cursor.path)))) return 0;
    const handle = await open(cursor.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || fileIdentity(stat) !== cursor.fileId || stat.size < cursor.size ||
          !(await checkDirectory(dirname(cursor.path)))) return 0;
      if (cursor.size === 0) {
        cursor.offset = 0;
        cursor.partial = null;
        return 0;
      }
      const source = cursor.parserState.source;
      const emit = (buf: Buffer) => {
        if (buf.length === 0 || buf.length > MAX_NATIVE_LINE_BYTES) return;
        const line = fastProjectLine(source, buf);
        if (line !== null) onLine(line);
      };
      await new Promise<void>((resolveDone, rejectDone) => {
        const input = handle.createReadStream({
          start: 0,
          end: cursor.size - 1,
          highWaterMark: 256 * 1024,
          autoClose: false,
        });
        const zstd = createZstdDecompress();
        let chunks: Buffer[] = [];
        let pendingBytes = 0;
        let overflowed = false;
        const flushLine = (tail?: Buffer) => {
          if (!overflowed) {
            if (chunks.length > 0) {
              if (tail && tail.length > 0) {
                chunks.push(tail);
                pendingBytes += tail.length;
              }
              if (pendingBytes <= MAX_NATIVE_LINE_BYTES) {
                emit(Buffer.concat(chunks, pendingBytes));
              }
            } else if (tail && tail.length > 0) {
              emit(tail);
            }
          }
          chunks = [];
          pendingBytes = 0;
          overflowed = false;
        };
        zstd.on("data", (chunk: Buffer) => {
          let start = 0;
          while (start < chunk.length) {
            const lf = chunk.indexOf(10, start);
            if (lf === -1) break;
            flushLine(chunk.subarray(start, lf));
            start = lf + 1;
          }
          if (start < chunk.length && !overflowed) {
            const rest = chunk.subarray(start);
            pendingBytes += rest.length;
            if (pendingBytes > MAX_NATIVE_LINE_BYTES) {
              chunks = [];
              overflowed = true;
            } else {
              chunks.push(Buffer.from(rest));
            }
          }
        });
        zstd.on("end", () => {
          flushLine();
          resolveDone();
        });
        const fail = (err: unknown) => {
          input.destroy();
          zstd.destroy();
          rejectDone(err);
        };
        input.on("error", fail);
        zstd.on("error", fail);
        input.pipe(zstd);
      });
      cursor.offset = cursor.size;
      cursor.partial = null;
      cursor.parserState.open = null;
      return cursor.size;
    } finally {
      await handle.close();
    }
  }

  readNative(cursor: NativeLogPosition, onLine: (line: string) => void): Promise<number> {
    return this.readSegments(cursor, Infinity, (bytes, newline) => {
      cursor.pendingBytes += bytes.length;
      if (cursor.pendingBytes <= MAX_NATIVE_LINE_BYTES) {
        if (!newline) {
          cursor.pending.push(Buffer.from(bytes));
          return;
        }
        const line = (cursor.pending.length ? Buffer.concat([...cursor.pending, bytes]) : bytes).toString("utf8").trim();
        if (line) onLine(line);
      }
      if (newline) cursor.pendingBytes = 0;
      cursor.pending = [];
    });
  }

  private async readSegments(
    cursor: LogPosition,
    maxBytes: number,
    consume: (bytes: Buffer, newline: boolean, eof: boolean) => void,
  ): Promise<number> {
    if (!(await checkDirectory(dirname(cursor.path)))) return 0;
    const handle = await open(cursor.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const initialOffset = cursor.offset;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || fileIdentity(stat) !== cursor.fileId || stat.size < cursor.size ||
          !(await checkDirectory(dirname(cursor.path)))) return 0;
      const end = Math.min(cursor.size, initialOffset + maxBytes);
      const buffer = Buffer.allocUnsafe(Math.min(256 * 1024, end - initialOffset));
      while (cursor.offset < end) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, end - cursor.offset), cursor.offset);
        if (!bytesRead) break;
        cursor.offset += bytesRead;
        const chunk = buffer.subarray(0, bytesRead);
        for (let start = 0; start < bytesRead;) {
          const lf = chunk.indexOf(10, start);
          const newline = lf !== -1;
          consume(chunk.subarray(start, newline ? lf : bytesRead), newline, cursor.offset === cursor.size);
          if (!newline) break;
          start = lf + 1;
        }
      }
      return cursor.offset - initialOffset;
    } finally {
      await handle.close();
    }
  }
}

export interface TokenLogScanOptions {
  maxFilesPerBatch?: number;
  maxBytesPerBatch?: number;
}

export interface TokenLogScanResult {
  calls: ParsedTokenCall[];
  replacedKeys: Array<{ prevKey: string; next: ParsedTokenCall }>;
  roots: TokenRootCoverage[];
  backfill: {
    status: "empty" | "scanning" | "complete";
    files: number;
    filesDone: number;
    bytes: number;
    bytesDone: number;
  };
  changed: boolean;
}

export interface TokenLogIngesterState {
  version: 1;
  files: Cursor[];
  claudeCalls: ParsedTokenCall[];
}

function budget(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function mergeClaude(previous: ParsedTokenCall, candidate: ParsedTokenCall): ParsedTokenCall {
  const latest = candidate.at >= previous.at ? candidate : previous;
  const at = latest.at;
  return {
    ...latest,
    output: Math.max(previous.output, candidate.output),
    start: validStart(previous.start ?? candidate.start, at),
  };
}

export class TokenLogIngester {
  private readonly roots: DiscoveredLogRoot[];
  private readonly reader = new LogScanner();
  private files = new Map<string, Cursor>();
  private claudeCalls = new Map<string, ParsedTokenCall>();
  private queue: Promise<void> = Promise.resolve();
  private lastCoverage = "";

  constructor(options: { roots?: readonly DiscoveredLogRoot[]; env?: Env; homeDir?: string } = {}) {
    this.roots = options.roots ? uniqueRoots(options.roots) : discoverTokenLogRoots(options.env, options.homeDir);
  }

  exportState(): TokenLogIngesterState {
    return structuredClone({
      version: 1,
      files: Array.from(this.files.values()),
      claudeCalls: Array.from(this.claudeCalls.values()),
    });
  }

  importState(snapshot: unknown): void {
    const state = snapshot as Partial<TokenLogIngesterState> | null;
    if (state?.version !== 1 || !Array.isArray(state.files) || !Array.isArray(state.claudeCalls)) return;
    const files = state.files.filter((file) =>
      file && typeof file.path === "string" && typeof file.fileId === "string" &&
      Number.isSafeInteger(file.offset) && file.offset >= 0 && file.offset <= file.size &&
      file.parserState?.source === file.source);
    this.files = new Map(structuredClone(files).map((file) => [fileKey(file), file]));
    this.claudeCalls = new Map(structuredClone(state.claudeCalls).filter((call) =>
      call?.source === "claude" && typeof call.key === "string").map((call) => [call.key, call]));
  }

  scanStep(options: TokenLogScanOptions = {}): Promise<TokenLogScanResult> {
    const run = this.queue.then(() => this.scan(options));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async scan(options: TokenLogScanOptions): Promise<TokenLogScanResult> {
    const maxFiles = budget(options.maxFilesPerBatch, 40);
    const maxBytes = budget(options.maxBytesPerBatch, 8 * 1024 * 1024);
    const roots: TokenRootCoverage[] = [];
    const discovered = new Map<string, { file: LogFile; coverage: TokenRootCoverage }>();
    for (const root of this.roots) {
      const { files, coverage } = await scanLogRoot(root, { compressed: true });
      roots.push(coverage);
      for (const file of files) {
        const key = fileKey(file);
        if (!discovered.has(key)) discovered.set(key, { file, coverage });
      }
    }
    const ordered = [...discovered.values()].sort((a, b) =>
      b.file.mtimeMs - a.file.mtimeMs || a.file.path.localeCompare(b.file.path));
    const calls = new Map<string, ParsedTokenCall>();
    const replaced = new Map<string, { prevKey: string; next: ParsedTokenCall }>();
    let changed = false;
    let processed = 0;
    let readBytes = 0;
    const backfill: TokenLogScanResult["backfill"] = {
      status: "scanning", files: ordered.length, filesDone: 0, bytes: 0, bytesDone: 0,
    };

    for (const { file, coverage } of ordered) {
      const key = fileKey(file);
      let cursor = this.files.get(key);
      if (cursor && resetLogPosition(cursor, file, true)) {
        this.files.delete(key);
        cursor = undefined;
        changed = true;
      }
      if (cursor && (file.path !== cursor.path || file.size !== cursor.size || file.mtimeMs !== cursor.mtimeMs)) {
        Object.assign(cursor, file);
        changed = true;
      }
      if ((cursor?.offset ?? 0) < file.size && processed < maxFiles && readBytes < maxBytes) {
        processed++;
        if (!cursor) {
          cursor = { ...file, offset: 0, parserState: createTokenParserState(file.source, file.path), partial: null };
          this.files.set(key, cursor);
        }
        const pending = cursor;
        const offset = cursor.offset;
        try {
          if (file.source === "opencode") {
            const dbCalls = await readOpenCodeDatabase(file.path);
            for (const call of dbCalls) calls.set(call.key, call);
            cursor.offset = cursor.size;
            cursor.partial = null;
          } else {
            await this.reader.read(cursor, maxBytes - readBytes, (line) => {
              const state = pending.parserState;
              const parser = state.source === "codex" ? parseCodexHistoryLine
                : state.source === "antigravity" ? parseAntigravityLine
                : state.source === "claude" ? parseClaudeHistoryLine : parsePiHistoryLine;
              const result = parser(line, state);
              pending.parserState = result.state;
              if (!result.call) return;
              let call = result.call;
              let previous = result.previous;
              if (call.source === "claude") {
                previous = this.claudeCalls.get(call.key);
                if (previous) call = mergeClaude(previous, call);
                this.claudeCalls.set(call.key, call);
              }
              if (previous && !calls.has(previous.key)) {
                if (JSON.stringify(previous) !== JSON.stringify(call)) {
                  replaced.set(call.key, { prevKey: previous.key, next: call });
                }
              } else {
                calls.set(call.key, call);
              }
            });
          }
        } catch (error) {
          coverage.error ??= errorLabel(error);
          if (file.path.endsWith(".zst") || file.source === "opencode") {
            cursor.offset = cursor.size;
            cursor.partial = null;
          }
        }
        const consumed = cursor.offset - offset;
        readBytes += consumed;
        changed ||= consumed > 0;
      }
      const offset = cursor?.offset ?? 0;
      backfill.bytes += file.size;
      backfill.bytesDone += offset;
      if (offset >= file.size) backfill.filesDone++;
    }
    const unreadableRoot = roots.some((root) => root.error !== null);
    if (!unreadableRoot) {
      for (const key of this.files.keys()) {
        if (!discovered.has(key)) {
          this.files.delete(key);
          changed = true;
        }
      }
    }
    backfill.status = backfill.files === 0 ? "empty"
      : backfill.filesDone < backfill.files ? "scanning" : "complete";
    const coverage = JSON.stringify({ roots, backfill });
    changed ||= coverage !== this.lastCoverage;
    this.lastCoverage = coverage;
    return {
      calls: [...calls.values()],
      replacedKeys: [...replaced.values()],
      roots,
      backfill,
      changed,
    };
  }
}
