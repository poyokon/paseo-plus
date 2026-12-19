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

export type NativeLogSource = "antigravity" | "codex" | "pi" | "omp";
export type NativeLogCall = ParsedTokenCall & { source: NativeLogSource; cwd: string };
export type NativeLogRoot = Pick<DiscoveredLogRoot, "path"> & { source: NativeLogSource };
export interface ParserState {
  sessionId: string;
  parentSessionId: string | null;
  agyLeadingSystem?: boolean;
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

function antigravityRoots(env: Env, home: string): Array<NativeLogRoot & { archived: boolean }> {
  const agy = resolve(env.ANTIGRAVITY_HOME || join(home, ".gemini", "antigravity-cli"));
  return [
    { source: "antigravity", path: basename(agy) === "brain" ? agy : join(agy, "brain"), archived: false },
    ...(env.ANTIGRAVITY_HOME ? [] : [
      { source: "antigravity" as const, path: join(home, ".gemini", "antigravity", "brain"), archived: false },
    ]),
  ];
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
  return [...antigravityRoots(env, home), ...nativeRoots(env, home, true)].flatMap(({ source, path }) => {
    const normalized = resolve(path);
    const key = source + ":" + normalized;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ source, path }];
  });
}

export function discoverTokenLogRoots(env: Env = process.env, homeDir = homedir()): DiscoveredLogRoot[] {
  const claude = env.CLAUDE_CONFIG_DIR || join(homeDir, ".claude");
  const opencode = env.OPENCODE_DATA_DIR || join(homeDir, ".local", "share", "opencode");
  return uniqueRoots([
    ...antigravityRoots(env, homeDir),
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
    ...(source === "antigravity" ? { agyLeadingSystem: true } : {}),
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

const AGY_SENDER_PREFIX = "sender=";
const AGY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGY_SENDER_UUID_GLOBAL_RE = /sender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

function extractAntigravityParentFromText(text: string, sessionId: string): string | null {
  const selfLower = sessionId.toLowerCase();
  AGY_SENDER_UUID_GLOBAL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = AGY_SENDER_UUID_GLOBAL_RE.exec(text)) !== null) {
    const parent = match[1]!.toLowerCase();
    if (parent !== selfLower) return parent;
  }
  return null;
}

function scanAgySenderChunk(projection: LineProjection, bytes: Buffer, sessionId: string): void {
  if (projection.agySenderParent) return;
  const selfLower = sessionId.toLowerCase();
  let buf = projection.agySenderMatch ?? "";
  for (let i = 0; i < bytes.length; i++) {
    const code = bytes[i]!;
    const ch = String.fromCharCode(code);
    if (buf.length < AGY_SENDER_PREFIX.length) {
      if (ch.toLowerCase() === AGY_SENDER_PREFIX[buf.length]) {
        buf += AGY_SENDER_PREFIX[buf.length]!;
      } else {
        buf = ch.toLowerCase() === "s" ? "s" : "";
      }
      continue;
    }
    const uuidPos = buf.length - AGY_SENDER_PREFIX.length;
    const expectHyphen = uuidPos === 8 || uuidPos === 13 || uuidPos === 18 || uuidPos === 23;
    const validChar = expectHyphen
      ? ch === "-"
      : (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
    if (validChar) {
      buf += ch.toLowerCase();
      if (buf.length === AGY_SENDER_PREFIX.length + 36) {
        const candidate = buf.slice(AGY_SENDER_PREFIX.length);
        if (AGY_UUID_RE.test(candidate) && candidate !== selfLower) {
          projection.agySenderParent = candidate;
          projection.agySenderMatch = undefined;
          return;
        }
        buf = "";
      }
    } else {
      buf = ch.toLowerCase() === "s" ? "s" : "";
    }
  }
  projection.agySenderMatch = buf || undefined;
}

function antigravityCallFromRow(
  row: Obj,
  state: Pick<ParserState, "sessionId" | "parentSessionId" | "cwd" | "model" | "effort">,
): NativeLogCall | undefined {
  const at = stamp(row.created_at);
  const isPlannerDone = row.type === "PLANNER_RESPONSE" && row.status === "DONE";
  const isPlannerCanceled = row.type === "PLANNER_RESPONSE" && row.status === "CANCELED";
  const isCheckpointDone = row.type === "CHECKPOINT" && row.status === "DONE";
  if ((!isPlannerDone && !isPlannerCanceled && !isCheckpointDone) || at === null) return undefined;
  const input = count(row.input_tokens);
  const cacheRead = count(row.cache_read_tokens);
  const cacheWrite = count(row.cache_write_tokens);
  const output = count(row.output_tokens);
  if (!input && !cacheRead && !cacheWrite && !output) return undefined;
  const step = typeof row.step_index === "number" && Number.isSafeInteger(row.step_index)
    ? row.step_index
    : str(row.step_index, 64);
  return {
    source: "antigravity",
    sessionId: state.sessionId,
    parentSessionId: state.parentSessionId,
    ...(state.effort ? { effort: state.effort } : {}),
    ...(state.parentSessionId ? { isSubagent: true } : {}),
    key: `agy:${state.sessionId}:${step ?? `${at}:${output}:${input}:${cacheRead}`}`,
    model: str(row.model, 240) ?? state.model,
    cwd: str(row.cwd, 4096) ?? state.cwd,
    at, start: null, input, cacheRead, output, cacheWrite, reasoning: 0,
  };
}

export function parseAntigravityLine(line: string, state: TokenParserState): LineResult {
  const row = json(line);
  if (row.type === "SYSTEM_MESSAGE") {
    if (state.agyLeadingSystem !== false && !state.parentSessionId) {
      const content = str(row.content, 4096);
      if (content) {
        const parent = extractAntigravityParentFromText(content, state.sessionId);
        if (parent) {
          return { state: { ...state, parentSessionId: parent, agyLeadingSystem: false } };
        }
      }
    }
    return { state };
  }
  const model = str(row.model, 240);
  const clearLeading = typeof row.type === "string" && state.agyLeadingSystem !== false;
  const updateModel = model !== null && model !== state.model;
  const nextState = clearLeading || updateModel
    ? {
        ...state,
        ...(clearLeading ? { agyLeadingSystem: false } : {}),
        ...(updateModel ? { model } : {}),
      }
    : state;
  const call = antigravityCallFromRow(row, nextState);
  if (!call) return { state: nextState };
  return {
    state: nextState,
    call: {
      ...call,
      cwd: call.cwd || null,
    },
  };
}

export function parseAntigravityNativeLine(line: string, state: ParserState, onCall: CallSink): void {
  const needLeading = state.agyLeadingSystem !== false && !state.parentSessionId;
  if (!needLeading && !state.open && !line.includes("PLANNER_RESPONSE") && !line.includes("CHECKPOINT")) return;
  const row = json(line);
  if (row.type === "SYSTEM_MESSAGE") {
    state.open = null;
    state.openInputAt = null;
    state.pendingRecord = false;
    if (needLeading) {
      const content = str(row.content, 4096);
      if (content) {
        const parent = extractAntigravityParentFromText(content, state.sessionId);
        if (parent) {
          state.parentSessionId = parent;
          state.agyLeadingSystem = false;
        }
      }
    }
    return;
  }
  if (typeof row.type === "string" && state.agyLeadingSystem !== false) {
    state.agyLeadingSystem = false;
  }
  if (row.type === "GENERIC") {
    if (state.open && state.openInputAt !== null) {
      const genericAt = stamp(row.created_at);
      if (genericAt !== null && validStart(state.openInputAt, genericAt) !== null) {
        const nextAt = state.pendingRecord ? Math.max(state.open.at, genericAt) : genericAt;
        state.pendingRecord = true;
        if (nextAt !== state.open.at || state.open.start !== state.openInputAt) {
          const previous = state.open;
          const next: NativeLogCall = {
            ...previous,
            start: state.openInputAt,
            at: nextAt,
          };
          state.open = next;
          onCall(next, previous);
        }
      }
    }
    return;
  }
  if (row.type === "CHECKPOINT" || (row.type === "PLANNER_RESPONSE" && row.status === "CANCELED")) {
    const rowModel = str(row.model, 240);
    if (rowModel) state.model = rowModel;
    const call = antigravityCallFromRow(row, state);
    if (call) {
      onCall(call, null);
    }
    return;
  }
  state.open = null;
  state.openInputAt = null;
  state.pendingRecord = false;
  const rowModel = str(row.model, 240);
  if (rowModel) state.model = rowModel;
  const call = antigravityCallFromRow(row, state);
  if (call) {
    state.open = call;
    state.openInputAt = call.at;
    state.pendingRecord = false;
    onCall(call, null);
  }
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
  "input_tokens", "cache_read_tokens", "cache_write_tokens", "cached_input_tokens", "cache_write_input_tokens",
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
  agySenderMatch?: string;
  agySenderParent?: string;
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

interface OpenCodeWatermark {
  timeUpdated: number;
  rowId: number;
  boundaryIds: string[];
}

interface Cursor extends LogPosition {
  parserState: TokenParserState;
  partial: LineProjection | null;
  compacted?: never;
  opencodeCursor?: OpenCodeWatermark;
}

type CursorIdentity = Pick<TokenParserState, "source" | "sessionId" | "parentSessionId">;
type CompactedCursor = Omit<Cursor, "parserState" | "compacted" | "partial"> & {
  compacted: true;
  partial: null;
  parserState: CursorIdentity;
};
type StoredCursor = Cursor | CompactedCursor;

function compactCursor(file: StoredCursor): CompactedCursor {
  const { source, sessionId, parentSessionId } = file.parserState;
  return { ...file, compacted: true, partial: null, parserState: { source, sessionId, parentSessionId } };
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

function codexLogicalStem(filePath: string): string {
  const base = basename(filePath);
  if (base.endsWith(".jsonl.zst")) return base.slice(0, -10);
  if (base.endsWith(".jsonl")) return base.slice(0, -6);
  return base;
}

function sanitizeOpenCodeWatermark(raw: unknown): OpenCodeWatermark | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as { timeUpdated?: unknown; rowId?: unknown; boundaryIds?: unknown };
  if (
    typeof rec.timeUpdated !== "number" || !Number.isSafeInteger(rec.timeUpdated) || rec.timeUpdated < 0 ||
    typeof rec.rowId !== "number" || !Number.isSafeInteger(rec.rowId) || rec.rowId < 0 ||
    !Array.isArray(rec.boundaryIds)
  ) {
    return undefined;
  }
  const boundaryIds: string[] = [];
  for (const id of rec.boundaryIds) {
    if (typeof id === "string" && id.length > 0 && id.length <= 1024 && boundaryIds.length < 256) {
      boundaryIds.push(id);
    }
  }
  return { timeUpdated: rec.timeUpdated, rowId: rec.rowId, boundaryIds };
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

async function readOpenCodeDatabase(
  filePath: string,
  watermark?: OpenCodeWatermark,
): Promise<{ calls: ParsedTokenCall[]; watermark: OpenCodeWatermark | undefined }> {
  if (typeof DatabaseSync !== "function") return { calls: [], watermark };
  if (!(await checkDirectory(dirname(filePath)))) return { calls: [], watermark };
  const st = await lstat(filePath);
  if (!st.isFile() || st.isSymbolicLink()) return { calls: [], watermark };
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'message'").get();
    if (!table) return { calls: [], watermark };
    const hasSession = Boolean(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session'").get(),
    );
    let activeWatermark = watermark;
    if (activeWatermark) {
      const maxRow = db.prepare("SELECT MAX(rowid) AS maxRowId FROM message").get() as { maxRowId?: unknown } | undefined;
      const dbMaxRowId = typeof maxRow?.maxRowId === "number" && Number.isSafeInteger(maxRow.maxRowId) ? maxRow.maxRowId : 0;
      if (dbMaxRowId < activeWatermark.rowId) {
        activeWatermark = undefined;
      }
    }
    const selectClause = hasSession
      ? "SELECT m.rowid AS row_id, m.id, m.session_id, m.time_created, m.time_updated, m.data, s.directory, s.parent_id FROM message m LEFT JOIN session s ON s.id = m.session_id"
      : "SELECT m.rowid AS row_id, m.id, m.session_id, m.time_created, m.time_updated, m.data, NULL AS directory, NULL AS parent_id FROM message m";
    const rows = (activeWatermark
      ? db.prepare(`${selectClause} WHERE m.data LIKE '%tokens%' AND (COALESCE(m.time_updated, m.time_created, 0) >= ? OR m.rowid > ?)`).all(
          activeWatermark.timeUpdated,
          activeWatermark.rowId,
        )
      : db.prepare(`${selectClause} WHERE m.data LIKE '%tokens%'`).all()) as Array<{
      row_id?: unknown;
      id?: unknown;
      session_id?: unknown;
      time_created?: unknown;
      time_updated?: unknown;
      data?: unknown;
      directory?: unknown;
      parent_id?: unknown;
    }>;
    const prevBoundary = activeWatermark ? new Set(activeWatermark.boundaryIds) : null;
    let nextTimeUpdated = activeWatermark?.timeUpdated ?? 0;
    let nextRowId = activeWatermark?.rowId ?? 0;
    const nextBoundary = new Set<string>(activeWatermark?.boundaryIds ?? []);
    let sawTokenRow = activeWatermark !== undefined;
    const result: ParsedTokenCall[] = [];
    for (const row of rows) {
      if (typeof row.data !== "string") continue;
      const rowId = typeof row.row_id === "number" && Number.isSafeInteger(row.row_id) && row.row_id >= 0 ? row.row_id : 0;
      const rowTime = stamp(row.time_updated) ?? stamp(row.time_created) ?? 0;
      const msgId = str(row.id, 1024);
      if (
        activeWatermark &&
        prevBoundary &&
        rowTime === activeWatermark.timeUpdated &&
        rowId <= activeWatermark.rowId &&
        msgId !== null &&
        prevBoundary.has(msgId)
      ) {
        continue;
      }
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
      sawTokenRow = true;
      if (rowId > nextRowId) nextRowId = rowId;
      if (rowTime > nextTimeUpdated) {
        nextTimeUpdated = rowTime;
        nextBoundary.clear();
        if (msgId) nextBoundary.add(msgId);
      } else if (rowTime === nextTimeUpdated && msgId && nextBoundary.size < 256) {
        nextBoundary.add(msgId);
      }
    }
    const nextWatermark: OpenCodeWatermark | undefined = sawTokenRow
      ? { timeUpdated: nextTimeUpdated, rowId: nextRowId, boundaryIds: [...nextBoundary] }
      : undefined;
    return { calls: result, watermark: nextWatermark };
  } finally {
    db.close();
  }
}

interface AntigravityDbSnapshot {
  parents: Map<string, string>;
  runningUpdatedAt: Map<string, number>;
}

const AGY_ACTIVE_MAX_AGE_MS = 10 * 60_000;

function parseSqliteTimestamp(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.trunc(value);
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("0001-")) return null;
  const parsed = Date.parse(trimmed.includes("T") ? trimmed : trimmed.replace(" ", "T"));
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : null;
}

function readAntigravityParentDatabase(filePath: string): AntigravityDbSnapshot {
  const parents = new Map<string, string>();
  const runningUpdatedAt = new Map<string, number>();
  if (typeof DatabaseSync !== "function") return { parents, runningUpdatedAt };
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    const addPair = (childRaw: unknown, parentRaw: unknown) => {
      const child = str(childRaw, 256);
      const parent = str(parentRaw, 256);
      if (!child || !parent || child.toLowerCase() === parent.toLowerCase()) return;
      parents.set(child, parent);
    };
    const hasSummaries = Boolean(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversation_summaries'").get(),
    );
    if (hasSummaries) {
      const cols = db.prepare("PRAGMA table_info(conversation_summaries)").all() as Array<{ name?: unknown }>;
      const colNames = new Set(cols.map((c) => c.name));
      if (colNames.has("conversation_id") && colNames.has("parent_conversation_id")) {
        const rows = db.prepare(
          "SELECT conversation_id, parent_conversation_id FROM conversation_summaries WHERE parent_conversation_id IS NOT NULL AND parent_conversation_id != ''",
        ).all() as Array<{ conversation_id?: unknown; parent_conversation_id?: unknown }>;
        for (const row of rows) addPair(row.conversation_id, row.parent_conversation_id);
      }
      if (colNames.has("conversation_id") && colNames.has("status") && colNames.has("last_modified_time")) {
        const rows = db.prepare(
          "SELECT conversation_id, last_modified_time FROM conversation_summaries WHERE status = 'CASCADE_RUN_STATUS_RUNNING'",
        ).all() as Array<{ conversation_id?: unknown; last_modified_time?: unknown }>;
        for (const row of rows) {
          const cid = str(row.conversation_id, 256);
          const updatedAt = parseSqliteTimestamp(row.last_modified_time);
          if (cid && updatedAt !== null) {
            const prev = runningUpdatedAt.get(cid);
            if (prev === undefined || updatedAt > prev) runningUpdatedAt.set(cid, updatedAt);
          }
        }
      }
    }
    const hasParents = Boolean(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversation_parents'").get(),
    );
    if (hasParents) {
      const cols = db.prepare("PRAGMA table_info(conversation_parents)").all() as Array<{ name?: unknown }>;
      if (cols.some((c) => c.name === "conversation_id") && cols.some((c) => c.name === "parent_id")) {
        const rows = db.prepare(
          "SELECT conversation_id, parent_id FROM conversation_parents WHERE parent_id IS NOT NULL AND parent_id != ''",
        ).all() as Array<{ conversation_id?: unknown; parent_id?: unknown }>;
        for (const row of rows) {
          const child = str(row.conversation_id, 256);
          if (child && !parents.has(child)) addPair(child, row.parent_id);
        }
      }
    }
  } finally {
    db.close();
  }
  return { parents, runningUpdatedAt };
}

export class AntigravityParentIndex {
  private readonly cache = new Map<
    string,
    { fileId: string; size: number; mtimeMs: number; snapshot: AntigravityDbSnapshot }
  >();

  async resolve(brainRoots: readonly string[]): Promise<Map<string, string>> {
    return (await this.resolveSnapshot(brainRoots)).parents;
  }

  async resolveSnapshot(
    brainRoots: readonly string[],
    now = Date.now(),
  ): Promise<{ parents: Map<string, string>; activeSessions: Set<string> }> {
    const parents = new Map<string, string>();
    const activeSessions = new Set<string>();
    const seen = new Set<string>();
    for (const root of brainRoots) {
      const dbPath = join(dirname(resolve(root)), "conversation_summaries.db");
      if (seen.has(dbPath)) continue;
      seen.add(dbPath);
      try {
        if (!(await checkDirectory(dirname(dbPath)))) continue;
        const st = await lstat(dbPath);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        let size = st.size;
        let mtimeMs = st.mtimeMs;
        const wal = await lstat(`${dbPath}-wal`).catch(() => null);
        if (wal?.isFile() && !wal.isSymbolicLink()) {
          size += wal.size;
          mtimeMs = Math.max(mtimeMs, wal.mtimeMs);
        }
        const fileId = fileIdentity(st);
        const cached = this.cache.get(dbPath);
        let snapshot: AntigravityDbSnapshot;
        if (cached && cached.fileId === fileId && cached.size === size && cached.mtimeMs === mtimeMs) {
          snapshot = cached.snapshot;
        } else {
          try {
            snapshot = readAntigravityParentDatabase(dbPath);
            this.cache.set(dbPath, { fileId, size, mtimeMs, snapshot });
          } catch {
            snapshot = cached?.snapshot ?? { parents: new Map(), runningUpdatedAt: new Map() };
          }
        }
        for (const [child, parent] of snapshot.parents) {
          if (!parents.has(child)) parents.set(child, parent);
        }
        for (const [cid, updatedAt] of snapshot.runningUpdatedAt) {
          if (now - updatedAt <= AGY_ACTIVE_MAX_AGE_MS && updatedAt <= now + 60_000) {
            activeSessions.add(cid);
          }
        }
      } catch {
        this.cache.delete(dbPath);
      }
    }
    for (const path of this.cache.keys()) {
      if (!seen.has(path)) this.cache.delete(path);
    }
    return { parents, activeSessions };
  }
}

const AGY_LEGACY_PEEK_MAX_BYTES = 64 * 1024;

async function peekAntigravityLeadingParent(filePath: string, expectedFileId: string, sessionId: string): Promise<string | null> {
  try {
    if (!(await checkDirectory(dirname(filePath)))) return null;
    const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || fileIdentity(stat) !== expectedFileId || !(await checkDirectory(dirname(filePath)))) {
        return null;
      }
      const limit = Math.min(stat.size, AGY_LEGACY_PEEK_MAX_BYTES);
      if (limit <= 0) return null;
      const buf = Buffer.allocUnsafe(limit);
      let read = 0;
      while (read < limit) {
        const { bytesRead } = await handle.read(buf, read, limit - read, read);
        if (!bytesRead) break;
        read += bytesRead;
      }
      let start = 0;
      while (start < read) {
        const lf = buf.indexOf(10, start);
        const end = lf === -1 ? read : lf;
        const slice = buf.subarray(start, end);
        const proj = newProjection();
        scanAgySenderChunk(proj, slice, sessionId);
        projectChunk(proj, slice);
        const line = projectedLine(proj);
        if (line !== null) {
          if (json(line).type === "SYSTEM_MESSAGE") {
            if (proj.agySenderParent) return proj.agySenderParent;
          } else {
            return null;
          }
        }
        if (lf === -1) break;
        start = lf + 1;
      }
      return null;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

const DAY_MS = 86_400_000;
const CURSOR_REST_MS = 7 * DAY_MS;

function isHotPath(root: DiscoveredLogRoot, parts: string[], hotSince: string): boolean {
  if (root.archived) return false;
  if (root.source !== "codex") return true;
  const shard = parts.slice(0, 3).join("/");
  return !/^\d{4}(?:\/\d{2}){0,2}$/.test(shard) || shard >= hotSince.slice(0, shard.length);
}

export async function scanLogRoot(
  root: DiscoveredLogRoot,
  { maxDepth = Infinity, cutoff = -Infinity, compressed = false, hotSince }: { maxDepth?: number; cutoff?: number; compressed?: boolean; hotSince?: string } = {},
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
        if (hotSince && !isHotPath(root, entry.isDirectory() ? parts : parts.slice(0, -1), hotSince)) continue;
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
    return this.readSegments(cursor, maxBytes, (bytes, newline, eof) => {
      cursor.partial ??= newProjection();
      if (
        cursor.source === "antigravity" &&
        cursor.parserState.agyLeadingSystem !== false &&
        !cursor.parserState.parentSessionId
      ) {
        scanAgySenderChunk(cursor.partial, bytes, cursor.parserState.sessionId);
      }
      projectChunk(cursor.partial, bytes);
      if (newline || eof) {
        const candidateParent = cursor.partial.agySenderParent ?? null;
        const line = projectedLine(cursor.partial);
        if (newline || line !== null) cursor.partial = null;
        if (line !== null) {
          if (
            cursor.source === "antigravity" &&
            cursor.parserState.agyLeadingSystem !== false &&
            !cursor.parserState.parentSessionId
          ) {
            if (json(line).type === "SYSTEM_MESSAGE") {
              if (candidateParent) {
                cursor.parserState.parentSessionId = candidateParent;
                cursor.parserState.agyLeadingSystem = false;
              }
            } else {
              cursor.parserState.agyLeadingSystem = false;
            }
          }
          onLine(line);
        }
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
  hotOnly?: boolean;
  maxFilesPerBatch?: number;
  maxBytesPerBatch?: number;
}

export interface TokenParentLink {
  source: TokenSource;
  sessionId: string;
  parentSessionId: string;
}

export interface TokenLogScanResult {
  calls: ParsedTokenCall[];
  replacedKeys: Array<{ prevKey: string; next: ParsedTokenCall }>;
  parentLinks?: TokenParentLink[];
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

export interface CompletedArchive {
  fileId: string;
  size: number;
  mtimeMs?: number;
  parentLink?: TokenParentLink;
}

interface CompletedArchiveEntry extends CompletedArchive {
  stem?: string;
}

export interface TokenLogIngesterState {
  version: 1;
  files: Array<Omit<StoredCursor, "parserState"> & {
    parserState: Pick<TokenParserState, "source" | "sessionId"> & Partial<Omit<TokenParserState, "open">> & {
      open?: (Omit<NativeLogCall, "cwd"> & { cwd?: string }) | null;
    };
  }>;
  completedArchives?: CompletedArchive[];
  claudeCalls: ParsedTokenCall[];
}

function isImmutableArchivePath(path: string): boolean {
  return path.endsWith(".zst");
}

function cursorCanRest(file: StoredCursor, now: number): boolean {
  return file.offset >= file.size && (isImmutableArchivePath(file.path) || now - file.mtimeMs > CURSOR_REST_MS);
}

function parentLinkOf({ source, sessionId, parentSessionId }: CursorIdentity): TokenParentLink | undefined {
  return parentSessionId && parentSessionId !== sessionId ? { source, sessionId, parentSessionId } : undefined;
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
  private readonly agyParents = new AntigravityParentIndex();
  private files = new Map<string, StoredCursor>();
  private completedArchives = new Map<string, CompletedArchiveEntry>();
  private claudeCalls = new Map<string, ParsedTokenCall>();
  private queue: Promise<void> = Promise.resolve();
  private lastCoverage = "";
  private coldProgress: TokenLogScanResult["backfill"] | null = null;
  private coldRoots = new Map<string, TokenRootCoverage>();
  private hotSince: string | null = null;

  constructor(options: { roots?: readonly DiscoveredLogRoot[]; env?: Env; homeDir?: string } = {}) {
    this.roots = options.roots ? uniqueRoots(options.roots) : discoverTokenLogRoots(options.env, options.homeDir);
  }

  exportState(): TokenLogIngesterState {
    const now = Date.now();
    const completedArchives: CompletedArchive[] = [];
    for (const archive of this.completedArchives.values()) {
      const { fileId, size, mtimeMs, parentLink } = archive;
      completedArchives.push({ fileId, size, ...(mtimeMs !== undefined && { mtimeMs }), ...(parentLink && { parentLink }) });
    }
    return {
      version: 1,
      files: Array.from(this.files.values(), (file) => {
        if (file.compacted || cursorCanRest(file, now)) return compactCursor(file);
        if (file.offset < file.size || file.partial) return structuredClone(file);
        const { source, sessionId, parentSessionId, cwd, model, effort, agyLeadingSystem,
          inputAt, lastTotal, lastCountTotal, pendingRecord, open, openInputAt } = file.parserState;
        const keepOpen = open && (source === "antigravity" || source === "codex");
        const compactOpen: NonNullable<TokenLogIngesterState["files"][number]["parserState"]["open"]> | null =
          keepOpen ? { ...open } : null;
        if (compactOpen?.cwd === cwd) delete compactOpen.cwd;
        return {
          ...file,
          ...(file.opencodeCursor && { opencodeCursor: structuredClone(file.opencodeCursor) }),
          parserState: {
            source, sessionId,
            ...(parentSessionId && { parentSessionId }),
            ...(cwd && { cwd }),
            ...(model && { model }),
            ...(effort && { effort }),
            ...(source === "antigravity" && agyLeadingSystem !== undefined && { agyLeadingSystem }),
            ...((source === "codex" || source === "claude") && inputAt !== null && { inputAt }),
            ...(source === "codex" && {
              ...(lastTotal !== null && { lastTotal }),
              ...(lastCountTotal != null && { lastCountTotal }),
            }),
            ...(compactOpen && {
              open: compactOpen,
              openInputAt,
              ...(pendingRecord && { pendingRecord }),
            }),
          },
        };
      }),
      ...(completedArchives.length > 0 ? { completedArchives } : {}),
      claudeCalls: structuredClone([...this.claudeCalls.values()]),
    };
  }

  importState(snapshot: unknown): void {
    const state = snapshot as Partial<TokenLogIngesterState> | null;
    if (state?.version !== 1 || !Array.isArray(state.files) || !Array.isArray(state.claudeCalls)) return;
    const nextFiles = new Map<string, StoredCursor>();
    const nextArchives = new Map<string, CompletedArchiveEntry>();
    if (Array.isArray(state.completedArchives)) {
      for (const archive of state.completedArchives) {
        if (
          archive &&
          typeof archive.fileId === "string" &&
          archive.fileId.length > 0 &&
          Number.isSafeInteger(archive.size) &&
          archive.size >= 0
        ) {
          nextArchives.set(archive.fileId, {
            fileId: archive.fileId, size: archive.size,
            mtimeMs: Number.isFinite(archive.mtimeMs) ? archive.mtimeMs : undefined,
            parentLink: archive.parentLink?.source === "codex" &&
              typeof archive.parentLink.sessionId === "string" && typeof archive.parentLink.parentSessionId === "string"
              ? archive.parentLink : undefined,
          });
        }
      }
    }
    for (const entry of state.files) {
      if (
        !entry ||
        typeof entry.path !== "string" ||
        typeof entry.fileId !== "string" ||
        !Number.isSafeInteger(entry.offset) ||
        entry.offset < 0 ||
        entry.offset > entry.size ||
        entry.parserState?.source !== entry.source
      ) {
        continue;
      }
      if (isImmutableArchivePath(entry.path) && entry.offset >= entry.size) {
        nextArchives.set(entry.fileId, {
          fileId: entry.fileId,
          size: entry.size,
          stem: codexLogicalStem(entry.path),
          mtimeMs: entry.mtimeMs,
          parentLink: entry.parserState.parentSessionId ? {
            source: entry.source, sessionId: entry.parserState.sessionId, parentSessionId: entry.parserState.parentSessionId,
          } : undefined,
        });
        continue;
      }
      const { compacted, ...cloned } = structuredClone(entry);
      if (compacted === true) {
        nextFiles.set(fileKey(cloned), {
          ...cloned, compacted: true, partial: null,
          parserState: {
            source: cloned.source,
            sessionId: cloned.parserState.sessionId,
            parentSessionId: cloned.parserState.parentSessionId ?? null,
          },
        });
        continue;
      }
      const file: Cursor = {
        ...cloned,
        parserState: {
          ...createTokenParserState(cloned.source, cloned.path),
          agyLeadingSystem: undefined,
          parentSessionId: null,
          ...cloned.parserState,
          open: cloned.parserState.open
            ? { ...cloned.parserState.open, cwd: cloned.parserState.open.cwd ?? cloned.parserState.cwd ?? "" }
            : null,
        },
      };
      const opencodeCursor = sanitizeOpenCodeWatermark(file.opencodeCursor);
      if (opencodeCursor) file.opencodeCursor = opencodeCursor;
      else delete file.opencodeCursor;
      nextFiles.set(fileKey(file), file);
    }
    this.files = nextFiles;
    this.completedArchives = nextArchives;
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
    const now = Date.now();
    const hotSince = new Date(now - DAY_MS).toISOString().slice(0, 10).replaceAll("-", "/");
    const hotOnly = options.hotOnly && this.hotSince === hotSince && this.coldProgress?.status !== "scanning";
    const roots: TokenRootCoverage[] = [];
    const coldRoots = hotOnly ? this.coldRoots : new Map<string, TokenRootCoverage>();
    const discovered = new Map<string, { file: LogFile; coverage: TokenRootCoverage; cold: boolean }>();
    const discoveredArchiveIds = new Set<string>();
    for (const root of this.roots) {
      const cached = coldRoots.get(root.path);
      if (hotOnly && root.archived) {
        if (cached) roots.push({ ...cached });
        continue;
      }
      const { files, coverage } = await scanLogRoot(root, { compressed: true, hotSince: hotOnly ? hotSince : undefined });
      roots.push(coverage);
      if (hotOnly && cached) coverage.files += cached.files;
      const coldCoverage = { ...coverage, files: root.archived ? files.length : 0 };
      if (!hotOnly) coldRoots.set(root.path, coldCoverage);
      for (const file of files) {
        const key = fileKey(file);
        const cold = !hotOnly && !isHotPath(root, relative(root.path, dirname(file.path)).split(sep), hotSince);
        if (cold && !root.archived) coldCoverage.files++;
        if (!discovered.has(key)) discovered.set(key, { file, coverage, cold });
        if (isImmutableArchivePath(file.path)) discoveredArchiveIds.add(file.fileId);
      }
    }
    const agyRoots = this.roots.filter((r) => r.source === "antigravity").map((r) => r.path);
    const agyParentMap = agyRoots.length > 0 ? await this.agyParents.resolve(agyRoots) : new Map<string, string>();
    const ordered = [...discovered.values()].sort((a, b) =>
      b.file.mtimeMs - a.file.mtimeMs || a.file.path.localeCompare(b.file.path));
    const calls = new Map<string, ParsedTokenCall>();
    const replaced = new Map<string, { prevKey: string; next: ParsedTokenCall }>();
    let changed = false;
    let processed = 0;
    let readBytes = 0;
    const progress = () => ({ status: "complete" as TokenLogScanResult["backfill"]["status"],
      files: 0, filesDone: 0, bytes: 0, bytesDone: 0 });
    const hotProgress = progress();
    const coldProgress = hotOnly ? this.coldProgress ?? progress() : progress();

    const seenArchiveIds = new Set<string>();
    const archiveByStem = new Map<string, CompletedArchiveEntry>();
    for (const archive of this.completedArchives.values()) {
      if (archive.stem) archiveByStem.set(archive.stem, archive);
    }

    const codexByStem = new Map<string, { key: string; cursor: StoredCursor }>();
    for (const [existingKey, existingCursor] of this.files) {
      if (existingCursor.source !== "codex") continue;
      const stem = codexLogicalStem(existingCursor.path);
      const prior = codexByStem.get(stem);
      const existingDone = existingCursor.offset >= existingCursor.size;
      const priorDone = prior ? prior.cursor.offset >= prior.cursor.size : false;
      if (!prior || (existingDone && !priorDone) || (existingDone === priorDone && existingCursor.offset > prior.cursor.offset)) {
        codexByStem.set(stem, { key: existingKey, cursor: existingCursor });
      }
    }

    for (const { file, coverage, cold } of ordered) {
      const backfill = cold ? coldProgress : hotProgress;
      backfill.files++;
      const isArchive = isImmutableArchivePath(file.path);
      if (isArchive) {
        const completed = this.completedArchives.get(file.fileId);
        if (completed && completed.size === file.size && (completed.mtimeMs === undefined || completed.mtimeMs === file.mtimeMs)) {
          if (!completed.stem) completed.stem = codexLogicalStem(file.path);
          completed.mtimeMs ??= file.mtimeMs;
          seenArchiveIds.add(file.fileId);
          backfill.bytes += file.size;
          backfill.bytesDone += file.size;
          backfill.filesDone++;
          continue;
        }
        if (completed) {
          if (completed.stem && archiveByStem.get(completed.stem) === completed) archiveByStem.delete(completed.stem);
          this.completedArchives.delete(file.fileId);
          changed = true;
        }
        const stem = codexLogicalStem(file.path);
        if (file.size === 0) {
          const entry: CompletedArchiveEntry = { fileId: file.fileId, size: 0, stem };
          this.completedArchives.set(file.fileId, entry);
          archiveByStem.set(stem, entry);
          seenArchiveIds.add(file.fileId);
          changed = true;
          backfill.filesDone++;
          continue;
        }
        const rawMatch = file.source === "codex" ? codexByStem.get(stem) : undefined;
        if (
          !completed && rawMatch &&
          rawMatch.cursor.offset >= rawMatch.cursor.size &&
          rawMatch.cursor.size > 0 &&
          !isImmutableArchivePath(rawMatch.cursor.path)
        ) {
          const entry: CompletedArchiveEntry = { fileId: file.fileId, size: file.size, stem, mtimeMs: file.mtimeMs,
            parentLink: parentLinkOf(rawMatch.cursor.parserState) };
          this.completedArchives.set(file.fileId, entry);
          archiveByStem.set(stem, entry);
          seenArchiveIds.add(file.fileId);
          if (!discovered.has(rawMatch.key)) this.files.delete(rawMatch.key);
          changed = true;
          backfill.bytes += file.size;
          backfill.bytesDone += file.size;
          backfill.filesDone++;
          continue;
        }
        const archivedMatch = archiveByStem.get(stem);
        if (!completed && archivedMatch && archivedMatch.size === file.size) {
          const entry: CompletedArchiveEntry = { ...archivedMatch, fileId: file.fileId, stem, mtimeMs: file.mtimeMs };
          this.completedArchives.set(file.fileId, entry);
          archiveByStem.set(stem, entry);
          seenArchiveIds.add(file.fileId);
          if (archivedMatch.fileId !== file.fileId && !discoveredArchiveIds.has(archivedMatch.fileId)) {
            this.completedArchives.delete(archivedMatch.fileId);
          }
          changed = true;
          backfill.bytes += file.size;
          backfill.bytesDone += file.size;
          backfill.filesDone++;
          continue;
        }
      }
      const key = fileKey(file);
      let cursor = this.files.get(key);
      if (!cursor && file.source === "codex" && !isArchive) {
        const stem = codexLogicalStem(file.path);
        const match = codexByStem.get(stem);
        if (match) {
          const prev = match.cursor;
          if (
            !isImmutableArchivePath(prev.path) &&
            file.path !== prev.path &&
            prev.offset > 0 &&
            file.size >= prev.offset
          ) {
            cursor = {
              ...prev,
              ...file,
              ...(prev.compacted && (file.size > prev.offset || file.mtimeMs !== prev.mtimeMs) && { offset: 0 }),
            };
            this.files.set(key, cursor);
            if (!discovered.has(match.key)) this.files.delete(match.key);
            codexByStem.set(stem, { key, cursor });
            changed = true;
          }
        }
      }
      if (cursor?.compacted && (cursor.offset < file.size || cursor.mtimeMs !== file.mtimeMs)) {
        this.files.delete(key);
        cursor = undefined;
        changed = true;
      }
      if (cursor) {
        if (file.source === "opencode") {
          if (file.fileId !== cursor.fileId) {
            this.files.delete(key);
            cursor = undefined;
            changed = true;
          } else if (file.path !== cursor.path || file.size !== cursor.size || file.mtimeMs !== cursor.mtimeMs) {
            Object.assign(cursor, file);
            cursor.offset = 0;
            changed = true;
          }
        } else if (resetLogPosition(cursor, file, true)) {
          this.files.delete(key);
          cursor = undefined;
          changed = true;
        } else if (file.path !== cursor.path || file.size !== cursor.size || file.mtimeMs !== cursor.mtimeMs) {
          Object.assign(cursor, file);
          changed = true;
        }
      }
      if (cursor && !cursor.compacted && file.source === "antigravity" && !cursor.parserState.parentSessionId) {
        const dbParent = agyParentMap.get(cursor.parserState.sessionId) ?? null;
        if (dbParent && dbParent !== cursor.parserState.sessionId) {
          cursor.parserState.parentSessionId = dbParent;
          cursor.parserState.agyLeadingSystem = false;
          changed = true;
        } else if (cursor.offset > 0 && cursor.parserState.agyLeadingSystem === undefined) {
          const peeked = await peekAntigravityLeadingParent(file.path, file.fileId, cursor.parserState.sessionId);
          if (peeked && peeked !== cursor.parserState.sessionId) {
            cursor.parserState.parentSessionId = peeked;
          }
          cursor.parserState.agyLeadingSystem = false;
          changed = true;
        }
      }
      if (!cursor?.compacted && (cursor?.offset ?? 0) < file.size && processed < maxFiles && readBytes < maxBytes) {
        processed++;
        if (!cursor) {
          const parserState = createTokenParserState(file.source, file.path);
          if (file.source === "antigravity") {
            const dbParent = agyParentMap.get(parserState.sessionId) ?? null;
            if (dbParent && dbParent !== parserState.sessionId) {
              parserState.parentSessionId = dbParent;
              parserState.agyLeadingSystem = false;
            }
          }
          cursor = { ...file, offset: 0, parserState, partial: null };
          this.files.set(key, cursor);
        }
        const pending = cursor;
        const offset = cursor.offset;
        try {
          if (file.source === "opencode") {
            const dbResult = await readOpenCodeDatabase(file.path, cursor.opencodeCursor);
            for (const call of dbResult.calls) calls.set(call.key, call);
            if (dbResult.watermark) cursor.opencodeCursor = dbResult.watermark;
            else delete cursor.opencodeCursor;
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
        if (isArchive && cursor.offset >= file.size) {
          this.files.delete(key);
          const stem = codexLogicalStem(file.path);
          const entry: CompletedArchiveEntry = { fileId: file.fileId, size: file.size, stem, mtimeMs: file.mtimeMs,
            parentLink: parentLinkOf(cursor.parserState) };
          this.completedArchives.set(file.fileId, entry);
          archiveByStem.set(stem, entry);
          seenArchiveIds.add(file.fileId);
          changed = true;
        }
      }
      const offset = cursor?.offset ?? 0;
      backfill.bytes += file.size;
      backfill.bytesDone += offset;
      if (offset >= file.size) backfill.filesDone++;
    }
    const unreadableRoot = roots.some((root) => root.error !== null);
    if (!hotOnly && !unreadableRoot) {
      for (const key of this.files.keys()) {
        if (!discovered.has(key)) {
          this.files.delete(key);
          changed = true;
        }
      }
      for (const fileId of this.completedArchives.keys()) {
        if (!seenArchiveIds.has(fileId)) {
          this.completedArchives.delete(fileId);
          changed = true;
        }
      }
    }
    const parentLinksMap = new Map<string, TokenParentLink>();
    for (const [sessionId, parentSessionId] of agyParentMap) {
      if (sessionId && parentSessionId && sessionId !== parentSessionId) {
        parentLinksMap.set(`antigravity:${sessionId}`, { source: "antigravity", sessionId, parentSessionId });
      }
    }
    for (const archive of this.completedArchives.values()) {
      const link = archive.parentLink;
      if (link) parentLinksMap.set(`${link.source}:${link.sessionId}`, link);
    }
    for (const [key, cursor] of this.files) {
      if (!cursor.compacted && cursorCanRest(cursor, now)) {
        this.files.set(key, compactCursor(cursor));
        changed = true;
      }
      const { source, sessionId, parentSessionId } = cursor.parserState;
      if (parentSessionId && sessionId && parentSessionId !== sessionId) {
        const key = `${source}:${sessionId}`;
        if (!parentLinksMap.has(key)) {
          parentLinksMap.set(key, { source, sessionId, parentSessionId });
        }
      }
    }
    coldProgress.status = coldProgress.filesDone < coldProgress.files ? "scanning" : "complete";
    if (!hotOnly) {
      this.coldProgress = coldProgress;
      this.coldRoots = coldRoots;
      this.hotSince = hotSince;
    }
    const backfill = {
      status: hotProgress.status,
      files: hotProgress.files + coldProgress.files,
      filesDone: hotProgress.filesDone + coldProgress.filesDone,
      bytes: hotProgress.bytes + coldProgress.bytes,
      bytesDone: hotProgress.bytesDone + coldProgress.bytesDone,
    };
    backfill.status = backfill.files === 0 ? "empty"
      : backfill.filesDone < backfill.files ? "scanning" : "complete";
    const coverage = JSON.stringify({ roots, backfill });
    changed ||= coverage !== this.lastCoverage;
    this.lastCoverage = coverage;
    return {
      calls: [...calls.values()],
      replacedKeys: [...replaced.values()],
      parentLinks: [...parentLinksMap.values()],
      roots,
      backfill,
      changed,
    };
  }
}
