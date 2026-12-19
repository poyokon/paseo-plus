import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { zstdCompressSync } from "node:zlib";
import type { DiscoveredLogRoot } from "../../shared/token-stats";

const sourceDir = new URL("../../", import.meta.url).href;
const loader = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(sourceDir) && !context.parentURL.includes("/node_modules/") &&
        specifier.startsWith(".") && !specifier.endsWith(".ts")) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});

const {
  createTokenParserState, discoverTokenLogRoots, parseAntigravityLine, parseAntigravityNativeLine, parseClaudeHistoryLine,
  parseCodexHistoryLine, parsePiHistoryLine, TokenLogIngester,
} = await import("./parsers");

test.after(() => loader.deregister());

const at = Date.parse("2026-12-06T12:00:00Z");
const time = (ms: number) => new Date(at + ms).toISOString();
const row = (value: unknown) => JSON.stringify(value);
const lines = (...values: unknown[]) => values.map(row).join("\n") + "\n";
const codex = (type: string, ms: number, payload: unknown) => ({ type, timestamp: time(ms), payload });
const usage = {
  input_tokens: 90, cached_input_tokens: 30, cache_write_input_tokens: 10,
  output_tokens: 25, reasoning_output_tokens: 28, total_tokens: 115,
};
const nativeRecord = codex("token_usage_record", 150, {
  usage, thread_token_usage: usage, response_id: "r1",
});
const legacyPair = codex("event_msg", 1_000, {
  type: "token_count", info: { last_token_usage: usage, total_token_usage: usage },
});

const claudeAssistant = (ms: number, output: number, requestId = "request") => ({
  type: "assistant", timestamp: time(ms), requestId, sessionId: "parent", cwd: "/中文",
  message: {
    id: "message", model: "claude-sonnet", content: [{ type: "text", text: "PRIVATE_RESPONSE" }],
    usage: { input_tokens: 3, cache_creation_input_tokens: 20, cache_read_input_tokens: 50, output_tokens: output },
  },
});

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(await realpath(tmpdir()), "token-parsers-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

async function log(path: string, text: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

test("discovers default and overridden roots and removes duplicate Claude paths", () => {
  const home = "/home/test";
  const defaults = discoverTokenLogRoots({}, home);
  assert.deepEqual(defaults.map(({ path }) => path), [
    home + "/.gemini/antigravity-cli/brain", home + "/.gemini/antigravity/brain",
    home + "/.codex/sessions", home + "/.codex/archived_sessions",
    home + "/.pi/agent/sessions", home + "/.omp/agent/sessions", home + "/.claude/projects",
    home + "/.config/claude/projects", home + "/.local/share/opencode",
  ]);
  const overrides = discoverTokenLogRoots({
    ANTIGRAVITY_HOME: "/agy/brain",
    CODEX_HOME: "/codex",
    PI_CODING_AGENT_DIR: "/pi",
    PI_CODING_AGENT_SESSION_DIR: "/sessions",
    CLAUDE_CONFIG_DIR: home + "/.config/claude",
    OPENCODE_DATA_DIR: "/opencode",
  }, home);
  assert.equal(overrides.length, 7);
  assert.equal(overrides[0]?.path, "/agy/brain");
  assert.equal(overrides.find((root) => root.source === "opencode")?.path, "/opencode");
  assert.deepEqual(overrides.filter((root) => root.source === "codex").map(({ path, archived }) => [path, archived]), [
    ["/codex/sessions", false], ["/codex/archived_sessions", true],
  ]);
  assert.equal(overrides.find((root) => root.source === "pi")?.path, "/sessions");
  assert.equal(discoverTokenLogRoots({ PI_CODING_AGENT_DIR: "/pi" }, home).find((root) => root.source === "pi")?.path, "/pi/sessions");
});

test("Antigravity counts fresh input as logged and excludes simulated timing", () => {
  const state = createTokenParserState("antigravity", "/brain/c1/.system_generated/logs/transcript.jsonl");
  const response = {
    type: "PLANNER_RESPONSE", status: "DONE", created_at: time(0), step_index: 0,
    model: "gemini", input_tokens: 12, cache_read_tokens: 300, output_tokens: 45,
  };
  const { call } = parseAntigravityLine(row(response), state);
  assert.deepEqual(call, {
    key: "agy:c1:0", source: "antigravity", sessionId: "c1", parentSessionId: null, start: null, at,
    cwd: null, model: "gemini", input: 12, cacheRead: 300, cacheWrite: 0, output: 45, reasoning: 0,
  });
  assert.equal(parseAntigravityLine(row({ ...response, step_index: undefined }), state).call?.key, `agy:c1:${at}:45:12:300`);
  assert.equal(parseAntigravityLine(row({ ...response, status: "RUNNING" }), state).call, undefined);
  assert.equal(parseAntigravityLine(row({ ...response, type: "USER_INPUT" }), state).call, undefined);
  assert.equal(parseAntigravityLine(row({ ...response, input_tokens: 0, cache_read_tokens: 0, output_tokens: 0 }), state).call, undefined);
  assert.equal(parseAntigravityLine("{bad", state).call, undefined);
});

test("Codex preserves the first input through pairing and keeps a new tool boundary for the next call", () => {
  const initial = createTokenParserState("codex", "/rollout-fallback.jsonl");
  const head = [
    codex("session_meta", 0, {
      id: "child", cwd: "/old", source: { subagent: { thread_spawn: { parent_thread_id: "parent" } } },
    }),
    codex("turn_context", 0, { cwd: "/new", model: "gpt" }),
    codex("event_msg", 10, { type: "user_message" }),
    codex("event_msg", 100, { type: "task_started" }),
  ].reduce((state, value) => parseCodexHistoryLine(row(value), state).state, initial);
  const first = parseCodexHistoryLine(row(nativeRecord), head);
  assert.equal(initial.sessionId, "rollout-fallback");
  assert.equal(head.open, null);
  assert.deepEqual(first.call, {
    key: first.call?.key, source: "codex", sessionId: "child", parentSessionId: "parent", isSubagent: true,
    cwd: "/new", model: "gpt", input: 50, cacheRead: 30, cacheWrite: 10, output: 25, reasoning: 25,
    start: null, at: at + 150,
  });

  const tool = parseCodexHistoryLine(row(codex("response_item", 200, { type: "custom_tool_call_output" })), first.state);
  const paired = parseCodexHistoryLine(row(legacyPair), tool.state);
  assert.equal(paired.previous?.key, first.call?.key);
  assert.equal(paired.call?.key, first.call?.key);
  assert.equal(paired.call?.start, at + 100);
  assert.equal(paired.call?.at, at + 1_000);
  assert.equal(parseCodexHistoryLine(row(legacyPair), paired.state).call, undefined);
  const newer = { ...usage, cache_write_input_tokens: 11 };
  const next = parseCodexHistoryLine(row(codex("event_msg", 2_000, {
    type: "token_count", info: { last_token_usage: usage, total_token_usage: newer },
  })), paired.state);
  assert.equal(next.call?.start, at + 200);
  assert.notEqual(next.call?.key, first.call?.key);
});

test("Pi extracts assistant, tool and summary usage and deduplicates by response or message ID", () => {
  const initial = createTokenParserState("pi", "/1234_fallback.jsonl");
  const session = parsePiHistoryLine(row({ type: "session", id: "actual", cwd: "/project" }), initial);
  const model = parsePiHistoryLine(row({ type: "model_change", modelId: "default" }), session.state);
  const usage = { input: 40, cacheRead: 50, cacheWrite: 5, output: 15, reasoning: 99 };
  const assistant = {
    type: "message", timestamp: time(1_000), message: {
      role: "assistant", timestamp: at, model: "primary", responseModel: "actual-model", id: "m1", usage,
    },
  };
  const first = parsePiHistoryLine(row(assistant), model.state);
  assert.deepEqual(first.call, {
    key: first.call?.key, source: "pi", sessionId: "actual", parentSessionId: null, model: "actual-model",
    cwd: "/project", at: at + 1_000, start: at, input: 40, cacheRead: 50, cacheWrite: 5, output: 15, reasoning: 15,
  });
  assert.equal(parsePiHistoryLine(row({ ...assistant, timestamp: time(2_000) }), model.state).call?.key, first.call?.key);
  const response = { ...assistant, message: { ...assistant.message, responseId: "r" } };
  assert.equal(parsePiHistoryLine(row(response), model.state).call?.key, parsePiHistoryLine(row({
    ...response, message: { ...response.message, id: "m2" },
  }), model.state).call?.key);
  for (const type of ["compaction", "branch_summary"]) {
    assert.equal(parsePiHistoryLine(row({ type, timestamp: time(5_000), usage }), first.state).call?.start, null);
  }
  const tool = parsePiHistoryLine(row({
    ...assistant, message: { ...assistant.message, role: "toolResult" },
  }), first.state);
  assert.equal(tool.call?.start, null);
  assert.notEqual(tool.call?.key, first.call?.key);
  assert.equal(parsePiHistoryLine(row({ ...assistant, timestamp: time(901_000) }), model.state).call?.start, null);
  const modelUsage = row({ type: "model_usage", timestamp: time(1_000), model: "omp-model", usage });
  assert.equal(parsePiHistoryLine(modelUsage, model.state).call, undefined);
  const omp = parsePiHistoryLine(modelUsage, createTokenParserState("omp", "/omp/file.jsonl")).call;
  assert.equal(omp?.output, 15);
  assert.equal(omp?.start, null);
  assert.equal(omp?.source, "omp");
});

test("Claude uses the nearest user/tool boundary and infers subagent parent from the path", () => {
  const initial = createTokenParserState("claude", "/projects/proj/parent/subagents/agent-a.jsonl");
  const user = parseClaudeHistoryLine(row({ type: "user", timestamp: time(0) }), initial);
  const tool = parseClaudeHistoryLine(row({ type: "tool_result", timestamp: time(600) }), user.state);
  const { call } = parseClaudeHistoryLine(row(claudeAssistant(800, 11)), tool.state);
  assert.deepEqual(call, {
    key: call?.key, source: "claude", sessionId: "agent-a", parentSessionId: "parent", isSubagent: true,
    cwd: "/中文", model: "claude-sonnet", input: 3, cacheRead: 50, cacheWrite: 20, output: 11, reasoning: 0,
    start: at + 600, at: at + 800,
  });
  assert.equal(parseClaudeHistoryLine(row(claudeAssistant(620, 11)), tool.state).call?.start, null);
  assert.notEqual(parseClaudeHistoryLine(row(claudeAssistant(800, 11, "other")), tool.state).call?.key, call?.key);
});

test("an empty backfill ends polling without reporting a completed import", async () => {
  const ingester = new TokenLogIngester({ roots: [] });
  const first = await ingester.scanStep();
  assert.deepEqual(first.backfill, {
    status: "empty", files: 0, filesDone: 0, bytes: 0, bytesDone: 0,
  });
  assert.equal(first.changed, true);
  assert.equal((await ingester.scanStep()).changed, false);
});

test("backfill scans the latest files first, observes file caps and counts coverage", async (t) => {
  const home = await fixture(t);
  const path = join(home, "brain");
  const create = (id: string) => join(path, id, ".system_generated/logs/transcript.jsonl");
  const data = lines({ type: "PLANNER_RESPONSE", status: "DONE", created_at: time(0), output_tokens: 3 });
  await log(create("old"), data);
  await log(create("new"), data);
  await log(join(path, "ignored.jsonl"), data);
  await utimes(create("old"), new Date(at), new Date(at));
  await utimes(create("new"), new Date(at + 10_000), new Date(at + 10_000));
  const ingester = new TokenLogIngester({ roots: [{ source: "antigravity", path, archived: false }] });
  const first = await ingester.scanStep({ maxFilesPerBatch: 1 });
  const bytes = Buffer.byteLength(data);
  assert.deepEqual(first.backfill, {
    status: "scanning", files: 2, filesDone: 1, bytes: bytes * 2, bytesDone: bytes,
  });
  assert.equal(first.roots[0]?.files, 2);
  assert.equal(first.calls[0]?.sessionId, "new");
  const next = await ingester.scanStep({ maxFilesPerBatch: 1 });
  assert.equal(next.calls[0]?.sessionId, "old");
  assert.equal(next.backfill.status, "complete");
  assert.equal((await ingester.scanStep()).changed, false);
});

test("byte-limited scanning resumes across restart and split UTF-8 without retaining prompt or response text", async (t) => {
  const home = await fixture(t);
  const path = join(home, "projects");
  const file = join(path, "project", "parent.jsonl");
  const data = lines({ type: "user", timestamp: time(0), message: { content: "PRIVATE_PROMPT".repeat(83) } }) +
    row(claudeAssistant(900, 5));
  await log(file, data.slice(0, -2));
  const roots: DiscoveredLogRoot[] = [{ source: "claude", path, archived: false }];
  let ingester = new TokenLogIngester({ roots });
  const limit = 17;
  let lastBytes = 0;
  let done = false;
  let restarted = false;
  while (!done) {
    const result = await ingester.scanStep({ maxBytesPerBatch: limit });
    assert.equal(result.calls.length, 0);
    assert.ok(result.backfill.bytesDone > lastBytes);
    assert.ok(result.backfill.bytesDone - lastBytes <= limit);
    lastBytes = result.backfill.bytesDone;
    done = result.backfill.status !== "scanning";
    const checkpoint = JSON.stringify(ingester.exportState());
    assert.doesNotMatch(checkpoint, /PRIVATE|PROMPT|RESPONSE/);
    if (!restarted && lastBytes > 200) {
      ingester = new TokenLogIngester({ roots });
      ingester.importState(JSON.parse(checkpoint));
      restarted = true;
    }
  }
  assert.ok(restarted);
  await appendFile(file, data.slice(-2) + "\n");
  const next = await ingester.scanStep({ maxBytesPerBatch: limit });
  assert.equal(next.calls.length, 1);
  assert.equal(next.calls[0]?.cwd, "/中文");
  assert.equal(next.calls[0]?.start, at);
  assert.equal(next.calls[0]?.output, 5);
});

test("Codex checkpoint follows an archived rollout and emits the paired timing replacement", async (t) => {
  const home = await fixture(t);
  const roots = discoverTokenLogRoots({ CODEX_HOME: home }, home).filter(({ source }) => source === "codex");
  const path = join(home, "sessions/2026/12/rollout-thread.jsonl");
  const archived = join(home, "archived_sessions/rollout-thread.jsonl");
  await log(path, lines(codex("response_item", 0, { type: "message", role: "user" }), nativeRecord));
  const initial = new TokenLogIngester({ roots });
  const first = await initial.scanStep();
  assert.equal(first.calls.length, 1);
  await mkdir(dirname(archived));
  await rename(path, archived);
  await appendFile(archived, lines(legacyPair, legacyPair));
  const ingester = new TokenLogIngester({ roots });
  ingester.importState(JSON.parse(JSON.stringify(initial.exportState())));
  const result = await ingester.scanStep();
  assert.equal(result.calls.length, 0);
  assert.equal(result.replacedKeys.length, 1);
  assert.equal(result.replacedKeys[0]?.prevKey, first.calls[0]?.key);
  assert.equal(result.replacedKeys[0]?.next.at, at + 1_000);
  assert.deepEqual(result.roots.map(({ archived, files }) => [archived, files]), [[false, 0], [true, 1]]);
  assert.equal(ingester.exportState().files[0]?.path, archived);
});

test("Claude coalesces streamed duplicates, keeping the largest output and latest timestamp across scans", async (t) => {
  const home = await fixture(t);
  const file = join(home, "project/parent.jsonl");
  await log(file, lines({ type: "user", timestamp: time(0) }, claudeAssistant(500, 5), claudeAssistant(800, 25)));
  const roots: DiscoveredLogRoot[] = [{ source: "claude", path: home, archived: false }];
  const initial = new TokenLogIngester({ roots });
  const first = await initial.scanStep();
  assert.equal(first.calls.length, 1);
  assert.equal(first.calls[0]?.output, 25);
  assert.equal(first.replacedKeys.length, 0);

  const ingester = new TokenLogIngester({ roots });
  ingester.importState(JSON.parse(JSON.stringify(initial.exportState())));
  await appendFile(file, lines(claudeAssistant(1_200, 30, "other"), claudeAssistant(1_500, 10)));
  const next = await ingester.scanStep();
  assert.equal(next.calls.length, 1);
  assert.equal(next.replacedKeys.length, 1);
  assert.equal(next.replacedKeys[0]?.prevKey, first.calls[0]?.key);
  assert.equal(next.replacedKeys[0]?.next.output, 25);
  assert.equal(next.replacedKeys[0]?.next.at, at + 1_500);
  assert.equal(next.replacedKeys[0]?.next.start, at);
});

test("ignores symlink files, nested directories, and configured root ancestors", async (t) => {
  const home = await fixture(t);
  const real = join(home, "outside");
  const path = join(home, "projects");
  const data = lines(claudeAssistant(800, 11));
  const file = join(real, "project/parent.jsonl");
  await log(file, data);
  await mkdir(join(path, "project"), { recursive: true });
  await symlink(file, join(path, "project/linked.jsonl"));
  await symlink(join(real, "project"), join(path, "linked-project"));
  await symlink(home, join(home, "alias"));
  const roots: DiscoveredLogRoot[] = [
    { source: "claude", path, archived: false },
    { source: "claude", path: join(home, "alias/outside"), archived: false },
  ];
  const result = await new TokenLogIngester({ roots }).scanStep();
  assert.equal(result.calls.length, 0);
  assert.deepEqual(result.roots.map((root) => root.files), [0, 0]);
  assert.ok(result.roots[1]?.error);
});

test("resets truncated and replaced files and serializes concurrent scans", async (t) => {
  const home = await fixture(t);
  const path = join(home, "pi.jsonl");
  const pi = (output: number) => ({ type: "message", timestamp: time(output), message: { role: "assistant", usage: { output } } });
  await log(path, lines({ type: "session", id: "first", cwd: "/old" }, pi(1), pi(2)));
  const ingester = new TokenLogIngester({ roots: [{ source: "pi", path: home, archived: false }] });
  const first = await Promise.all([ingester.scanStep(), ingester.scanStep()]);
  assert.deepEqual(first.map(({ calls }) => calls.length), [2, 0]);
  await writeFile(path, lines(pi(3)));
  const truncated = await ingester.scanStep();
  assert.deepEqual(truncated.calls.map(({ sessionId, cwd, output }) => [sessionId, cwd, output]), [["pi", null, 3]]);
  const replacement = join(home, "replacement");
  await log(replacement, lines(pi(4)));
  await rename(replacement, path);
  assert.equal((await ingester.scanStep()).calls[0]?.output, 4);
});

test("portion is additive across shared boundaries and includes calls ending now", async () => {
  const { portion, spreadIntoBuckets } = await import("../live-speed/buckets");
  const now = at + 60_000;
  for (const start of [null, now, now + 1]) {
    const call = { start, at: now, output: 7 };
    assert.equal(portion(call, at, now), 7);
    assert.equal(portion(call, now, now + 10_000), 0);
    assert.equal(portion(call, at, now) + portion(call, now, now + 10_000), portion(call, at, now + 10_000));
    const shares: Array<[number, number]> = [];
    spreadIntoBuckets(call, at, 8, (index, share) => shares.push([index, share]));
    assert.deepEqual(shares, [[6, 7]]);
  }
  const timed = { start: at, at: now, output: 7 };
  const mid = at + 30_000;
  assert.equal(portion(timed, at, mid) + portion(timed, mid, now), 7);
});

test("native polling waits for a newline, preserves split UTF-8, follows moved rollouts, and skips archived_sessions", async (t) => {
  const { NativeLogTailer } = await import("../live-speed/native-logs");
  const home = await fixture(t);
  const path = join(home, "sessions/rollout-thread.jsonl");
  const moved = join(home, "sessions/moved/rollout-thread.jsonl");
  const archived = join(home, "archived_sessions/rollout-thread.jsonl");
  const head = Buffer.from(lines(codex("session_meta", 0, { id: "thread", cwd: "/中文" })));
  const split = head.indexOf(Buffer.from("中")) + 1;
  await log(path, "");
  await appendFile(path, head.subarray(0, split));
  const calls: Array<[string, number, string | undefined]> = [];
  const tailer = new NativeLogTailer({
    roots: [
      { source: "codex", path: dirname(path) },
      { source: "codex", path: dirname(archived) },
    ],
    onCall: (call, previous) => calls.push([call.cwd, call.at, previous?.key]),
    now: () => Date.now(),
  });
  assert.equal(await tailer.poll(true), false);
  await appendFile(path, Buffer.concat([head.subarray(split), Buffer.from(row(nativeRecord))]));
  assert.equal(await tailer.poll(false), false);
  await appendFile(path, "\n");
  assert.equal(await tailer.poll(false), true);
  assert.deepEqual(calls, [["/中文", at + 150, undefined]]);

  await mkdir(dirname(moved), { recursive: true });
  await rename(path, moved);
  await appendFile(moved, lines(legacyPair));
  assert.equal(await tailer.poll(true), true);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1]?.slice(0, 2), ["/中文", at + 1_000]);
  assert.ok(calls[1]?.[2]);
  assert.equal(await tailer.poll(true), false);

  await mkdir(dirname(archived), { recursive: true });
  await writeFile(archived, lines(codex("session_meta", 0, { id: "archived-thread", cwd: "/中文" }), nativeRecord));
  assert.equal(await tailer.poll(true), false);
  assert.equal(calls.length, 2);
});

test("Codex ingests .jsonl.zst archives, extracts session UUID, skips them in live tailer, and tolerates corrupt zst", async (t) => {
  const { NativeLogTailer } = await import("../live-speed/native-logs");
  const home = await fixture(t);
  const roots = discoverTokenLogRoots({ CODEX_HOME: home }, home).filter(({ source }) => source === "codex");
  const uuid = "01a1a128-027b-79b2-86d2-b9f2b64a23df";
  const zstPath = join(home, `sessions/2026/11/03/rollout-2026-11-03T19-25-16-${uuid}.jsonl.zst`);
  const corruptPath = join(home, "archived_sessions/rollout-2026-10-01T00-00-00-corrupt.jsonl.zst");
  assert.equal(createTokenParserState("codex", zstPath).sessionId, uuid);

  const hugeText = "X".repeat(12_000);
  const payload = lines(
    codex("session_meta", 0, { id: uuid, cwd: "/repo" }),
    codex("turn_context", 0, { cwd: "/repo", model: "gpt-6.2-sol" }),
    codex("response_item", 100, { type: "message", role: "user", content: [{ type: "input_text", text: hugeText }] }),
    codex("response_item", 120, { type: "message", role: "assistant", content: [{ type: "output_text", text: hugeText + '"user"' }] }),
    nativeRecord,
    legacyPair,
  );
  await mkdir(dirname(zstPath), { recursive: true });
  await writeFile(zstPath, zstdCompressSync(Buffer.from(payload, "utf8")));
  await mkdir(dirname(corruptPath), { recursive: true });
  await writeFile(corruptPath, Buffer.from("not-a-valid-zstd-frame"));

  const ingester = new TokenLogIngester({ roots });
  const first = await ingester.scanStep();
  assert.equal(first.backfill.status, "complete");
  assert.equal(first.backfill.files, 2);
  assert.equal(first.backfill.filesDone, 2);
  assert.equal(first.calls.length, 1);
  assert.equal(first.calls[0]?.sessionId, uuid);
  assert.equal(first.calls[0]?.model, "gpt-6.2-sol");
  assert.equal(first.calls[0]?.cwd, "/repo");
  assert.equal(first.calls[0]?.start, at + 100);
  assert.equal(first.calls[0]?.at, at + 1_000);
  assert.equal(first.calls[0]?.input, 50);
  assert.equal(first.calls[0]?.cacheRead, 30);
  assert.equal(first.calls[0]?.output, 25);
  assert.ok(first.roots.find((r) => r.archived)?.error);

  // Subsequent scan should not re-read either the completed archive or the corrupt archive.
  const second = await ingester.scanStep();
  assert.equal(second.calls.length, 0);
  assert.equal(second.backfill.status, "complete");

  // Live tailer must ignore compressed .jsonl.zst archives.
  const liveCalls: number[] = [];
  const tailer = new NativeLogTailer({
    roots: [{ source: "codex", path: join(home, "sessions") }],
    onCall: () => liveCalls.push(1),
    now: () => Date.now(),
  });
  assert.equal(await tailer.poll(true), false);
  assert.equal(liveCalls.length, 0);
});

test("Antigravity ingester preserves cache_read_tokens through line projection", async (t) => {
  const home = await fixture(t);
  const path = join(home, "brain");
  const file = join(path, "conv-1", ".system_generated/logs/transcript.jsonl");
  await log(file, lines({
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: time(0),
    step_index: 3,
    model: "gemini-4-neon-high",
    input_tokens: 1200,
    cache_read_tokens: 85000,
    output_tokens: 450,
    content: "PRIVATE_TEXT",
  }));
  const ingester = new TokenLogIngester({ roots: [{ source: "antigravity", path, archived: false }] });
  const res = await ingester.scanStep();
  assert.equal(res.calls.length, 1);
  assert.equal(res.calls[0]?.input, 1200);
  assert.equal(res.calls[0]?.cacheRead, 85000);
  assert.equal(res.calls[0]?.output, 450);
});

test("Codex pairs token_usage_record and token_count even when cumulative baselines diverge and deduplicates repeats", () => {
  const initial = createTokenParserState("codex", "/rollout-guardian.jsonl");
  const start = parseCodexHistoryLine(row(codex("event_msg", 100, { type: "task_started" })), initial).state;
  const rec = parseCodexHistoryLine(row(codex("token_usage_record", 150, {
    usage,
    thread_token_usage: { ...usage, input_tokens: 2_920_868, total_tokens: 2_925_664 },
    response_id: "resp-guardian-1",
  })), start);
  assert.ok(rec.call);
  const countDifferentBaseline = codex("event_msg", 1_000, {
    type: "token_count",
    info: {
      last_token_usage: usage,
      total_token_usage: { ...usage, input_tokens: 2_399_065, total_tokens: 2_401_826 },
    },
  });
  const paired = parseCodexHistoryLine(row(countDifferentBaseline), rec.state);
  assert.equal(paired.previous?.key, rec.call?.key);
  assert.equal(paired.call?.key, rec.call?.key);
  assert.equal(paired.call?.at, at + 1_000);
  // Repeated token_count with the same divergent total_token_usage must not emit a duplicate call.
  const repeat = parseCodexHistoryLine(row(countDifferentBaseline), paired.state);
  assert.equal(repeat.call, undefined);
});

test("OpenCode ingests SQLite message tokens with reasoning merged into output and session metadata", async (t) => {
  const home = await fixture(t);
  const dbPath = join(home, "opencode.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
  `);
  db.prepare("INSERT INTO session VALUES (?, ?, ?)").run("ses-1", "/work/app", null);
  db.prepare("INSERT INTO session VALUES (?, ?, ?)").run("ses-sub", "/work/app", "ses-1");
  db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(
    "msg-1",
    "ses-1",
    at,
    at + 5_000,
    JSON.stringify({
      role: "assistant",
      modelID: "gemini-3.7-flash-high",
      time: { created: at, completed: at + 5_000 },
      tokens: { input: 15_000, output: 110, reasoning: 349, cache: { read: 4_000, write: 200 } },
    }),
  );
  db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(
    "msg-2",
    "ses-sub",
    at + 6_000,
    at + 7_000,
    JSON.stringify({
      role: "assistant",
      modelID: "gpt-5",
      time: { created: at + 6_000, completed: at + 7_000 },
      tokens: { input: 500, output: 80, reasoning: 0, cache: { read: 0, write: 0 } },
    }),
  );
  db.close();

  const ingester = new TokenLogIngester({ roots: [{ source: "opencode", path: home, archived: false }] });
  const res = await ingester.scanStep();
  assert.equal(res.backfill.status, "complete");
  assert.equal(res.roots[0]?.files, 1);
  assert.equal(res.calls.length, 2);
  const main = res.calls.find((c) => c.sessionId === "ses-1");
  assert.equal(main?.source, "opencode");
  assert.equal(main?.input, 15_000);
  assert.equal(main?.cacheRead, 4_000);
  assert.equal(main?.cacheWrite, 200);
  assert.equal(main?.output, 459);
  assert.equal(main?.reasoning, 349);
  assert.equal(main?.start, at);
  assert.equal(main?.at, at + 5_000);
  assert.equal(main?.cwd, "/work/app");
  const sub = res.calls.find((c) => c.sessionId === "ses-sub");
  assert.equal(sub?.parentSessionId, "ses-1");
  assert.equal(sub?.isSubagent, true);
  assert.equal((await ingester.scanStep()).calls.length, 0);
});

test("Codex guardian rollouts extract top-level parent_thread_id through line projection", async (t) => {
  const root = await fixture(t);
  const dayDir = join(root, "2026", "12", "08");
  await mkdir(dayDir, { recursive: true });
  const parentId = "01a24717-2525-72f0-84f3-01ed9ed8eb86";
  const childId = "01a2472d-ce6e-78f2-b100-158584794f82";
  const file = join(dayDir, `rollout-2026-12-08T01-08-34-${childId}.jsonl`);
  await writeFile(file, [
    JSON.stringify({
      timestamp: "2026-12-08T01:08:34.000Z",
      type: "session_meta",
      payload: {
        id: childId,
        session_id: parentId,
        parent_thread_id: parentId,
        cwd: "/work/repo",
        source: { subagent: { other: "guardian" } },
        base_instructions: { text: "X".repeat(8_000) },
      },
    }),
    JSON.stringify({
      timestamp: "2026-12-08T01:08:35.000Z",
      type: "turn_context",
      payload: { model: "codex-auto-review", effort: "low" },
    }),
    JSON.stringify({
      timestamp: "2026-12-08T01:08:37.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: 1_200, cached_input_tokens: 200, output_tokens: 150 },
          total_token_usage: { input_tokens: 1_200, cached_input_tokens: 200, output_tokens: 150, total_tokens: 1_350 },
        },
      },
    }),
  ].join("\n") + "\n");

  const ingester = new TokenLogIngester({ roots: [{ source: "codex", path: root, archived: false }] });
  const res = await ingester.scanStep();
  assert.equal(res.calls.length, 1);
  assert.equal(res.calls[0]?.sessionId, childId);
  assert.equal(res.calls[0]?.parentSessionId, parentId);
  assert.equal(res.calls[0]?.isSubagent, true);
  assert.equal(res.calls[0]?.effort, "low");
});

test("Antigravity subagent transcripts extract step-0 sender parent UUID without retaining prompt text", async (t) => {
  const root = await fixture(t);
  const parentId = "87140b7b-67fb-40ac-aaa9-24d5bd61d3c3";
  const childId = "ad53c947-e474-438d-8890-722b865261af";
  const logDir = join(root, childId, ".system_generated", "logs");
  await mkdir(logDir, { recursive: true });
  const secretPrompt = "SECRET_PROMPT_MUST_NOT_LEAK_INTO_CURSOR";
  const file = join(logDir, "transcript.jsonl");
  await writeFile(file, [
    JSON.stringify({
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: "2026-12-08T10:46:39Z",
      content: `[Message] timestamp=2026-12-08T10:46:39Z sender=${parentId} priority=HIGH ${secretPrompt}`,
    }),
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-08T10:46:45Z",
      model: "gemini-4-neon-high",
      input_tokens: 4_000,
      cache_read_tokens: 1_500,
      output_tokens: 320,
    }),
  ].join("\n") + "\n");

  const ingester = new TokenLogIngester({ roots: [{ source: "antigravity", path: root, archived: false }] });
  const res = await ingester.scanStep();
  assert.equal(res.calls.length, 1);
  assert.equal(res.calls[0]?.sessionId, childId);
  assert.equal(res.calls[0]?.parentSessionId, parentId);
  assert.equal(res.calls[0]?.isSubagent, true);
  assert.equal(JSON.stringify(ingester.exportState()).includes(secretPrompt), false);
});

test("Antigravity /swarm workers extract parent UUID past leading system board notices across byte-limited restarts without false-matching coordinator replies", async (t) => {
  const home = await fixture(t);
  const brain = join(home, "brain");
  const coordinatorId = "4aeab8fd-872a-4ef7-9cc4-9830baf6a415";
  const workerId = "b9b36d7e-4c97-4929-849b-be7ac880c3d0";
  const secretPrompt = "SWARM_SECRET_BRIEF_MUST_NOT_LEAK";

  // 1. Swarm worker: step 0 is sender=system board notice, step 1 is sender=<coordinator>, step 2 is PLANNER_RESPONSE.
  const workerFile = join(brain, workerId, ".system_generated", "logs", "transcript.jsonl");
  const workerData = lines(
    {
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: time(0),
      content: `[Message] timestamp=${time(0)} sender=system priority=MESSAGE_PRIORITY_HIGH content=[swarm] new board message #17`,
    },
    {
      step_index: 1,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: time(100),
      content: `[Message] timestamp=${time(100)} sender=${coordinatorId} priority=MESSAGE_PRIORITY_HIGH content=You have just started. ${secretPrompt}`,
    },
    {
      step_index: 2,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: time(1_000),
      model: "gemini-4-neon-high",
      input_tokens: 15_000,
      cache_read_tokens: 5_000,
      output_tokens: 420,
    },
  );
  await log(workerFile, workerData);

  // 2. Coordinator: step 0 is USER_INPUT, later step has SYSTEM_MESSAGE with sender=<workerId>.
  // Coordinator must NEVER treat a worker's reply as its own parent!
  const coordFile = join(brain, coordinatorId, ".system_generated", "logs", "transcript.jsonl");
  await log(coordFile, lines(
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: time(0),
      content: "<USER_REQUEST>/swarm fix bug</USER_REQUEST>",
    },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: time(500),
      model: "gemini-4-neon-high",
      input_tokens: 10_000,
      cache_read_tokens: 0,
      output_tokens: 200,
    },
    {
      step_index: 2,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: time(2_000),
      content: `[Message] timestamp=${time(2_000)} sender=${workerId} priority=MESSAGE_PRIORITY_HIGH content=Worker finished`,
    },
    {
      step_index: 3,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: time(3_000),
      model: "gemini-4-neon-high",
      input_tokens: 2_000,
      cache_read_tokens: 10_000,
      output_tokens: 150,
    },
  ));

  const roots: DiscoveredLogRoot[] = [{ source: "antigravity", path: brain, archived: false }];

  // Byte-limited scan (17B per batch) with mid-line restart verifies streaming sender detection + zero prompt leak.
  let ingester = new TokenLogIngester({ roots });
  const collected = [];
  let latestParentLinks: Array<{ source: string; sessionId: string; parentSessionId: string }> = [];
  let restarted = false;
  let guard = 0;
  while (guard++ < 2_000) {
    const res = await ingester.scanStep({ maxFilesPerBatch: 2, maxBytesPerBatch: 17 });
    collected.push(...res.calls);
    if (res.parentLinks) latestParentLinks = res.parentLinks;
    const checkpoint = JSON.stringify(ingester.exportState());
    assert.equal(checkpoint.includes(secretPrompt), false, "checkpoint must never retain swarm brief text");
    if (!restarted && res.backfill.bytesDone > 120) {
      ingester = new TokenLogIngester({ roots });
      ingester.importState(JSON.parse(checkpoint));
      restarted = true;
    }
    if (res.backfill.status === "complete") break;
  }
  assert.ok(restarted);
  const workerCall = collected.find((c) => c.sessionId === workerId);
  assert.ok(workerCall, "expected worker PLANNER_RESPONSE call");
  assert.equal(workerCall.parentSessionId, coordinatorId);
  assert.equal(workerCall.isSubagent, true);
  assert.equal(workerCall.output, 420);

  const coordCalls = collected.filter((c) => c.sessionId === coordinatorId);
  assert.equal(coordCalls.length, 2);
  for (const call of coordCalls) {
    assert.equal(call.parentSessionId, null);
    assert.equal(call.isSubagent, undefined);
  }
  assert.deepEqual(latestParentLinks, [
    { source: "antigravity", sessionId: workerId, parentSessionId: coordinatorId },
  ]);
});

test("Antigravity ingester resolves forked /swarm parents from conversation_summaries.db and migrates legacy cursors", async (t) => {
  const home = await fixture(t);
  const brain = join(home, "brain");
  const coordinatorId = "b27cd53d-eb91-4dba-b9fc-0a05b33eb8f8";
  const forkedWorkerId = "5c92a640-a182-4186-95da-76a7d63f375a";
  const legacyWorkerId = "97bc8ed1-63a2-4f8b-aec6-5a537f562d69";
  const secretPrompt = "LEGACY_MIGRATION_SECRET_TEXT";

  // Forked worker starts with copied USER_INPUT (no leading SYSTEM_MESSAGE), parent only in conversation_summaries.db.
  await log(join(brain, forkedWorkerId, ".system_generated", "logs", "transcript.jsonl"), lines(
    { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: time(0), content: "copied parent prompt" },
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: time(1_000), model: "gemini-4-neon-high", input_tokens: 1_000, output_tokens: 250 },
  ));

  // Legacy worker has L0 sender=system, L1 sender=<coordinator>, simulating an already-scanned pre-fix cursor.
  const legacyFile = join(brain, legacyWorkerId, ".system_generated", "logs", "transcript.jsonl");
  await log(legacyFile, lines(
    { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", created_at: time(0), content: `sender=system [swarm] #6` },
    { step_index: 1, type: "SYSTEM_MESSAGE", status: "DONE", created_at: time(100), content: `sender=${coordinatorId} ${secretPrompt}` },
    { step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", created_at: time(2_000), model: "gemini-4-neon-high", input_tokens: 2_000, output_tokens: 300 },
  ));

  // 1. Write sibling conversation_summaries.db with forked worker's parent_conversation_id.
  const dbPath = join(home, "conversation_summaries.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      parent_conversation_id TEXT
    );
  `);
  db.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run(forkedWorkerId, coordinatorId);
  db.close();

  const roots: DiscoveredLogRoot[] = [{ source: "antigravity", path: brain, archived: false }];
  const initial = new TokenLogIngester({ roots });
  const first = await initial.scanStep();
  const forkedCall = first.calls.find((c) => c.sessionId === forkedWorkerId);
  assert.equal(forkedCall?.parentSessionId, coordinatorId);
  assert.equal(forkedCall?.isSubagent, true);

  // 2. Simulate pre-fix persisted state WITHOUT conversation_summaries.db: legacy cursor at EOF with parentSessionId: null
  //    and agyLeadingSystem: undefined. Migration must recover parentSessionId via bounded head peek without leaking prompt.
  await rm(dbPath);
  const legacyState = initial.exportState();
  const legacyCursor = legacyState.files.find((f) => f.parserState.sessionId === legacyWorkerId)!;
  legacyCursor.parserState.parentSessionId = null;
  delete legacyCursor.parserState.agyLeadingSystem;

  const migrated = new TokenLogIngester({ roots });
  migrated.importState(legacyState);
  const migratedRes = await migrated.scanStep();
  assert.equal(migratedRes.calls.length, 0, "migrated EOF file should not re-emit historical calls");
  assert.ok(
    migratedRes.parentLinks?.some((l) => l.sessionId === legacyWorkerId && l.parentSessionId === coordinatorId),
    "legacy swarm cursor must emit recovered parent link",
  );
  assert.equal(JSON.stringify(migrated.exportState()).includes(secretPrompt), false);

  // 3. Corrupt conversation_summaries.db degrades gracefully without failing scan coverage.
  await writeFile(dbPath, "not-a-sqlite-db");
  const resilient = new TokenLogIngester({ roots });
  const res = await resilient.scanStep();
  assert.equal(res.roots[0]?.error, null);
  assert.equal(res.calls.find((c) => c.sessionId === legacyWorkerId)?.parentSessionId, coordinatorId);
});

test("Codex .jsonl to .jsonl.zst compression and cross-device moves carry cursor completion without re-emitting", async (t) => {
  const home = await fixture(t);
  const roots = discoverTokenLogRoots({ CODEX_HOME: home }, home).filter(({ source }) => source === "codex");
  const uuid = "01a258f9-4d48-76a3-a94c-5ac759ddebc1";
  const rawPath = join(home, `sessions/2026/12/09/rollout-2026-12-09T14-41-18-${uuid}.jsonl`);
  const zstPath = join(home, `sessions/2026/12/09/rollout-2026-12-09T14-41-18-${uuid}.jsonl.zst`);
  const archivedZstPath = join(home, `archived_sessions/rollout-2026-12-09T14-41-18-${uuid}.jsonl.zst`);
  const payload = lines(
    codex("session_meta", 0, { id: uuid, cwd: "/repo" }),
    codex("turn_context", 0, { cwd: "/repo", model: "gpt-6.3-astra" }),
    codex("event_msg", 50, { type: "user_message" }),
    nativeRecord,
    legacyPair,
  );
  await log(rawPath, payload);

  const ingester1 = new TokenLogIngester({ roots });
  const first = await ingester1.scanStep();
  assert.equal(first.calls.length, 1);
  assert.equal(first.backfill.status, "complete");

  // Compress .jsonl -> .jsonl.zst (brand-new inode) and remove .jsonl.
  await writeFile(zstPath, zstdCompressSync(Buffer.from(payload, "utf8")));
  await rm(rawPath);

  const ingester2 = new TokenLogIngester({ roots });
  ingester2.importState(JSON.parse(JSON.stringify(ingester1.exportState())));
  const afterCompress = await ingester2.scanStep();
  assert.equal(afterCompress.calls.length, 0);
  assert.equal(afterCompress.replacedKeys.length, 0);
  assert.equal(afterCompress.backfill.status, "complete");
  assert.equal(afterCompress.backfill.filesDone, 1);
  const stateAfterCompress = ingester2.exportState();
  assert.equal(stateAfterCompress.files.length, 0);
  assert.equal(stateAfterCompress.completedArchives?.length, 1);
  const firstArchiveId = stateAfterCompress.completedArchives![0]!.fileId;

  // Simulate cross-device copy to archived_sessions (new inode, same logical stem & size).
  await mkdir(dirname(archivedZstPath), { recursive: true });
  await writeFile(archivedZstPath, zstdCompressSync(Buffer.from(payload, "utf8")));
  await rm(zstPath);
  const afterArchiveCopy = await ingester2.scanStep();
  assert.equal(afterArchiveCopy.calls.length, 0);
  assert.equal(afterArchiveCopy.backfill.filesDone, 1);
  const stateAfterCopy = ingester2.exportState();
  assert.equal(stateAfterCopy.files.length, 0);
  assert.equal(stateAfterCopy.completedArchives?.length, 1);
  assert.notEqual(stateAfterCopy.completedArchives![0]!.fileId, firstArchiveId);

  // Simulate cross-device copy of an uncompressed .jsonl with newly appended turn.
  const uuid2 = "01a258f9-4d48-76a3-a94c-5ac759ddebc2";
  const raw2 = join(home, `sessions/2026/12/10/rollout-2026-12-10T01-00-00-${uuid2}.jsonl`);
  const archived2 = join(home, `archived_sessions/rollout-2026-12-10T01-00-00-${uuid2}.jsonl`);
  await log(raw2, payload);
  const scan2 = await ingester2.scanStep();
  assert.equal(scan2.calls.length, 1);
  const nextUsage = { ...usage, output_tokens: 40, total_tokens: 155 };
  const nextCount = codex("event_msg", 3_000, {
    type: "token_count",
    info: { last_token_usage: nextUsage, total_token_usage: { ...usage, total_tokens: 270 } },
  });
  await writeFile(archived2, payload + lines(nextCount));
  await rm(raw2);
  const afterMoveAppend = await ingester2.scanStep();
  assert.equal(afterMoveAppend.calls.length, 1);
  assert.equal(afterMoveAppend.calls[0]?.output, 40);
});

test("OpenCode SQLite cursor watermark prevents re-reading historical rows on WAL touches and reads only new messages", async (t) => {
  const home = await fixture(t);
  const dbPath = join(home, "opencode.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE noise (id INTEGER PRIMARY KEY, note TEXT);
  `);
  db.prepare("INSERT INTO session VALUES (?, ?, ?)").run("ses-1", "/work/app", null);
  db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(
    "msg-1",
    "ses-1",
    at,
    at + 5_000,
    JSON.stringify({
      role: "assistant",
      modelID: "gemini-4-neon",
      time: { created: at, completed: at + 5_000 },
      tokens: { input: 1_000, output: 100, reasoning: 20, cache: { read: 500, write: 0 } },
    }),
  );

  const roots: DiscoveredLogRoot[] = [{ source: "opencode", path: home, archived: false }];
  const ingester = new TokenLogIngester({ roots });
  const first = await ingester.scanStep();
  assert.equal(first.calls.length, 1);
  assert.equal(first.calls[0]?.output, 120);

  // Touching WAL with unrelated writes or checkpointing must emit 0 calls.
  db.prepare("INSERT INTO noise (note) VALUES (?)").run("wal-touch");
  const afterWalTouch = await ingester.scanStep();
  assert.equal(afterWalTouch.calls.length, 0);

  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  const afterCheckpoint = await ingester.scanStep();
  assert.equal(afterCheckpoint.calls.length, 0);

  // Persisted watermark survives restart and only reads newly inserted messages.
  const restarted = new TokenLogIngester({ roots });
  const checkpoint = ingester.exportState();
  assert.deepEqual(Object.keys(checkpoint.files[0]!.parserState).sort(), ["sessionId", "source"]);
  restarted.importState(JSON.parse(JSON.stringify(checkpoint)));
  db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(
    "msg-2",
    "ses-1",
    at + 8_000,
    at + 10_000,
    JSON.stringify({
      role: "assistant",
      modelID: "gemini-4-neon",
      time: { created: at + 8_000, completed: at + 10_000 },
      tokens: { input: 2_000, output: 200, reasoning: 50, cache: { read: 0, write: 0 } },
    }),
  );
  const afterInsert = await restarted.scanStep();
  assert.equal(afterInsert.calls.length, 1);
  assert.equal(afterInsert.calls[0]?.output, 250);

  // Touching WAL again after restart emits 0 calls.
  db.prepare("INSERT INTO noise (note) VALUES (?)").run("wal-touch-2");
  assert.equal((await restarted.scanStep()).calls.length, 0);
  db.close();
});

test("Antigravity includes CHECKPOINT and CANCELED usage while keeping live-speed untimed and pairing intact", () => {
  const hist0 = createTokenParserState("antigravity", "/brain/c1/.system_generated/logs/transcript.jsonl");
  const doneRow = {
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: time(0),
    step_index: 10,
    model: "gemini-4-neon-high",
    input_tokens: 1_000,
    cache_read_tokens: 5_000,
    output_tokens: 200,
  };
  const checkpointRow = {
    type: "CHECKPOINT",
    status: "DONE",
    created_at: time(2_000),
    step_index: 11,
    input_tokens: 3_901,
    cache_read_tokens: 510_488,
    cache_write_tokens: 120,
    output_tokens: 6_402,
  };
  const canceledRow = {
    type: "PLANNER_RESPONSE",
    status: "CANCELED",
    created_at: time(4_000),
    step_index: 12,
    model: "gemini-4-neon-xhigh",
    input_tokens: 3_295,
    cache_read_tokens: 347_796,
    output_tokens: 2_785,
  };
  const runningCheckpoint = {
    type: "CHECKPOINT",
    status: "RUNNING",
    created_at: time(5_000),
    step_index: 13,
    input_tokens: 100,
    output_tokens: 10,
  };

  const r1 = parseAntigravityLine(row(doneRow), hist0);
  assert.equal(r1.call?.output, 200);
  assert.equal(r1.state.model, "gemini-4-neon-high");

  const r2 = parseAntigravityLine(row(checkpointRow), r1.state);
  assert.equal(r2.call?.key, "agy:c1:11");
  assert.equal(r2.call?.model, "gemini-4-neon-high");
  assert.equal(r2.call?.input, 3_901);
  assert.equal(r2.call?.cacheRead, 510_488);
  assert.equal(r2.call?.cacheWrite, 120);
  assert.equal(r2.call?.output, 6_402);

  const r3 = parseAntigravityLine(row(canceledRow), r2.state);
  assert.equal(r3.call?.key, "agy:c1:12");
  assert.equal(r3.call?.model, "gemini-4-neon-xhigh");
  assert.equal(r3.call?.output, 2_785);

  assert.equal(parseAntigravityLine(row(runningCheckpoint), r3.state).call, undefined);

  // Live native line parser: CHECKPOINT and CANCELED emit start: null without breaking open PLANNER_RESPONSE + GENERIC pairing.
  const nativeState = createTokenParserState("antigravity", "/brain/c1/.system_generated/logs/transcript.jsonl");
  const emitted: Array<{ key: string; start: number | null; at: number; output: number; replaced: boolean }> = [];
  const sink = (call: { key: string; start: number | null; at: number; output: number }, previous: unknown) => {
    emitted.push({ key: call.key, start: call.start, at: call.at, output: call.output, replaced: previous !== null });
  };
  parseAntigravityNativeLine(row(doneRow), nativeState, sink);
  parseAntigravityNativeLine(row(checkpointRow), nativeState, sink);
  parseAntigravityNativeLine(row({ type: "GENERIC", status: "DONE", created_at: time(5_000), step_index: 14 }), nativeState, sink);
  parseAntigravityNativeLine(row(canceledRow), nativeState, sink);

  assert.equal(emitted.length, 4);
  assert.deepEqual(emitted[0], { key: "agy:c1:10", start: null, at, output: 200, replaced: false });
  assert.deepEqual(emitted[1], { key: "agy:c1:11", start: null, at: at + 2_000, output: 6_402, replaced: false });
  assert.deepEqual(emitted[2], { key: "agy:c1:10", start: at, at: at + 5_000, output: 200, replaced: true });
  assert.deepEqual(emitted[3], { key: "agy:c1:12", start: null, at: at + 4_000, output: 2_785, replaced: false });

  // A standalone CANCELED or CHECKPOINT followed by GENERIC must remain start: null (untimed).
  const standaloneState = createTokenParserState("antigravity", "/brain/c2/.system_generated/logs/transcript.jsonl");
  const standaloneEmitted: Array<{ key: string; start: number | null }> = [];
  parseAntigravityNativeLine(row(canceledRow), standaloneState, (c) => standaloneEmitted.push({ key: c.key, start: c.start }));
  parseAntigravityNativeLine(row({ type: "GENERIC", status: "DONE", created_at: time(9_000), step_index: 15 }), standaloneState, (c) => standaloneEmitted.push({ key: c.key, start: c.start }));
  assert.deepEqual(standaloneEmitted, [{ key: "agy:c2:12", start: null }]);
  assert.equal(standaloneState.open, null);
});

test("completed immutable .zst archives persist minimal metadata, fast-skip on incremental scans, and migrate legacy cursors", async (t) => {
  const { LogScanner, statLogFile } = await import("./parsers");
  const home = await fixture(t);
  const roots = discoverTokenLogRoots({ CODEX_HOME: home }, home).filter(({ source }) => source === "codex");
  const uuid = "01a258f9-4d48-76a3-a94c-5ac759ddebf9";
  const parent = "01a24717-2525-72f0-84f3-01ed9ed8eb86";
  const zstPath = join(home, `archived_sessions/rollout-2026-12-09T14-41-18-${uuid}.jsonl.zst`);
  const payload = lines(
    codex("session_meta", 0, { id: uuid, cwd: "/repo", parent_thread_id: parent }),
    codex("turn_context", 0, { cwd: "/repo", model: "gpt-6.3-astra" }),
    codex("event_msg", 50, { type: "user_message" }),
    nativeRecord,
    legacyPair,
  );
  await mkdir(dirname(zstPath), { recursive: true });
  await writeFile(zstPath, zstdCompressSync(Buffer.from(payload, "utf8")));
  const info = (await statLogFile(zstPath, "codex"))!;

  const ingester1 = new TokenLogIngester({ roots });
  const first = await ingester1.scanStep();
  assert.equal(first.calls.length, 1);
  assert.equal(first.backfill.status, "complete");

  const exported = ingester1.exportState();
  assert.equal(exported.files.length, 0);
  const parentLink = { source: "codex", sessionId: uuid, parentSessionId: parent };
  assert.deepEqual(exported.completedArchives, [{ fileId: info.fileId, size: info.size, mtimeMs: info.mtimeMs, parentLink }]);
  assert.equal(JSON.stringify(exported).includes("parserState"), false);
  assert.equal(JSON.stringify(exported).includes(zstPath), false);

  // Reloading persisted state fast-skips unchanged .zst archives without invoking LogScanner.read.
  const readSpy = t.mock.method(LogScanner.prototype, "read");
  const ingester2 = new TokenLogIngester({ roots });
  ingester2.importState(JSON.parse(JSON.stringify(exported)));
  const second = await ingester2.scanStep();
  assert.equal(second.calls.length, 0);
  assert.equal(second.backfill.status, "complete");
  assert.equal(second.backfill.filesDone, 1);
  assert.deepEqual(second.parentLinks, [parentLink]);
  assert.equal(readSpy.mock.callCount(), 0);
  const third = await ingester2.scanStep();
  assert.equal(third.changed, false);
  assert.equal(readSpy.mock.callCount(), 0);

  // Backward-compatible import of a legacy cursor entry for a completed .zst promotes it to completedArchives and fast-skips.
  const legacyState = {
    version: 1 as const,
    files: [
      {
        ...info,
        offset: info.size,
        parserState: createTokenParserState("codex", zstPath),
        partial: null,
      },
    ],
    claudeCalls: [],
  };
  const ingester3 = new TokenLogIngester({ roots });
  ingester3.importState(legacyState);
  const migratedExport = ingester3.exportState();
  assert.equal(migratedExport.files.length, 0);
  assert.deepEqual(migratedExport.completedArchives, [{ fileId: info.fileId, size: info.size, mtimeMs: info.mtimeMs }]);
  const migratedScan = await ingester3.scanStep();
  assert.equal(migratedScan.calls.length, 0);
  assert.equal(migratedScan.backfill.filesDone, 1);
  assert.equal(readSpy.mock.callCount(), 0);

  // Overwriting the .zst with a different size invalidates the fast-skip and re-parses it.
  const nextUsage = { ...usage, output_tokens: 77, total_tokens: 192 };
  const updatedPayload = payload + lines(codex("event_msg", 2_000, {
    type: "token_count",
    info: { last_token_usage: nextUsage, total_token_usage: { ...usage, total_tokens: 307 } },
  }));
  await writeFile(zstPath, zstdCompressSync(Buffer.from(updatedPayload, "utf8")));
  const afterRewrite = await ingester3.scanStep();
  assert.equal(afterRewrite.calls.length, 2);
  assert.equal(readSpy.mock.callCount(), 1);
  assert.equal(ingester3.exportState().files.length, 0);
  assert.equal(ingester3.exportState().completedArchives?.length, 1);
});

test("hot scans avoid old Codex shards and archives; a compact cursor replays an edited file without doubling folded calls", async (t) => {
  const { TokenStatsStore } = await import("./store");
  const home = await fixture(t);
  const now = at + 10 * 86_400_000;
  t.mock.method(Date, "now", () => now);
  const cold = join(home, "sessions/2026/12/06/rollout-child.jsonl");
  const hot = join(home, "sessions/2026/12/16/rollout-hot.jsonl");
  const archive = join(home, "archived_sessions/rollout-archive.jsonl");
  const parent = "01a24717-2525-72f0-84f3-01ed9ed8eb86";
  const child = "01a2472d-ce6e-78f2-b100-158584794f82";
  await log(cold, lines(
    codex("session_meta", 0, { id: child, cwd: "/repo", parent_thread_id: parent }),
    codex("turn_context", 0, { cwd: "/repo", model: "gpt", effort: "high" }),
    nativeRecord, legacyPair,
  ));
  await utimes(cold, new Date(at), new Date(at));
  const roots = discoverTokenLogRoots({ CODEX_HOME: home }, home).filter(({ source }) => source === "codex");
  const first = new TokenLogIngester({ roots });
  const scanned = await first.scanStep();
  assert.equal(scanned.calls.length, 1);
  const saved = first.exportState();
  assert.deepEqual(saved.files[0]?.parserState, { source: "codex", sessionId: child, parentSessionId: parent });
  const store = new TokenStatsStore({ maxFoldedKeys: 0 });
  assert.equal(store.ingestCalls(scanned.calls, now), true);

  const ingester = new TokenLogIngester({ roots });
  ingester.importState(saved);
  assert.deepEqual((await ingester.scanStep()).parentLinks, [{ source: "codex", sessionId: child, parentSessionId: parent }]);
  const secondUsage = { ...usage, output_tokens: 75, total_tokens: 165 };
  await appendFile(cold, lines(codex("event_msg", 2_000, {
    type: "token_count", info: {
      last_token_usage: secondUsage,
      total_token_usage: { ...secondUsage, total_tokens: 280 },
    },
  })));
  await log(hot, lines(codex("session_meta", 0, { id: "hot", cwd: "/repo" }), legacyPair));
  await log(archive, lines(codex("session_meta", 0, { id: "archive", cwd: "/repo" }), legacyPair));
  const hotScan = await ingester.scanStep({ hotOnly: true });
  assert.deepEqual(hotScan.calls.map((call) => call.sessionId), ["hot"]);
  const repaired = await ingester.scanStep();
  const replayed = repaired.calls.filter((call) => call.sessionId === child);
  assert.deepEqual(replayed.map((call) => call.model), ["gpt", "gpt"]);
  assert.equal(replayed[0]?.key, scanned.calls[0]?.key);
  assert.equal(store.ingestCalls(replayed, now), true);
  assert.equal(store.buildSnapshot({ range: "30d", utcOffsetMinutes: 0, now }).totals.calls, 2);
  assert.ok(repaired.calls.some((call) => call.sessionId === "archive"));
});
