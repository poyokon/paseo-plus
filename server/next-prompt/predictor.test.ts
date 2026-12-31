import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate, setTimeout } from "node:timers/promises";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { AgentSuggestionState, NextPromptEvent } from "../../shared/next-prompt";

// Paseo bundles extensionless TypeScript imports. Resolve those same files under native Node tests.
const sourceDir = new URL("../../", import.meta.url).href;
const loader = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(sourceDir) && !context.parentURL.includes("/node_modules/")
      && specifier.startsWith(".") && !specifier.endsWith(".ts")) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});
const { hookIdentity } = await import("../../test-support/plugin-context");
const [
  { registerNextPrompt: contribute },
  { DEFAULT_NEXT_PROMPT_SETTINGS, dismissNextPromptRpc, nextPromptSettings, nextPromptSettingsSchema, nextPromptSubscription, refreshNextPromptRpc },
  { parseSuggestions, predictNextPrompts, readRecentConversation, redactSecrets, runPlainCompletion },
  { SuggestionStore },
] = await Promise.all([
  import("./feature"),
  import("../../shared/next-prompt"),
  import("./predictor"),
  import("./store"),
]).finally(() => loader.deregister());

type Paseo = PluginHandlerContext["paseo"];
type Refetch = ReturnType<Paseo["agents"]["ref"]>["timeline"]["refetch"];
type TimelinePage = Awaited<ReturnType<Refetch>>;
type TimelineEntry = TimelinePage["entries"][number];
type ListAgents = Paseo["agents"]["list"];
type AgentList = Awaited<ReturnType<ListAgents>>;

const suggestion = { label: "继续检查", prompt: "请检查刚才修改的接口。" };
const successText = JSON.stringify({ suggestions: [suggestion] });
const testConversationId = "055a398f-db14-4c5f-abbb-1bf03f8120a7";

async function agyFixture(t: TestContext, payload: object, options: { exitCode?: number; cleanupExitCode?: number; hold?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "next-prompt-test-agy-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const binaryPath = join(directory, "agy");
  const logPath = join(directory, "calls.jsonl");
  await writeFile(logPath, "");
  await writeFile(binaryPath, [
    `#!${process.execPath}`,
    'const { appendFileSync } = require("node:fs");',
    'const args = process.argv.slice(2);',
    `appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, cwd: process.cwd() }) + "\\n");`,
    `if (args[0] === "conversations") process.exit(${options.cleanupExitCode ?? 0});`,
    options.hold ? "setInterval(() => {}, 1000);" : `process.stdout.write(${JSON.stringify(JSON.stringify(payload))});`,
    `process.exitCode = ${options.exitCode ?? 0};`,
    "",
  ].join("\n"), { mode: 0o700 });
  return {
    binaryPath,
    agyBrainRoot: join(directory, "brain"),
    async calls(): Promise<{ args: string[]; cwd: string }[]> {
      const lines = (await readFile(logPath, "utf8")).trim();
      return lines ? lines.split("\n").map((line) => JSON.parse(line)) : [];
    },
  };
}

function chatResponse(content = successText) {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }));
}

function entry(turnId: string, type: "user_message" | "assistant_message", text: string): TimelineEntry {
  return { turnId, item: { type, text } } as TimelineEntry;
}

function childFinished(turnId: string): TimelineEntry {
  return { turnId, item: { type: "tool_call", name: "agent_finished" } } as TimelineEntry;
}

function page(entries: TimelineEntry[], overrides: Partial<TimelinePage> = {}): TimelinePage {
  return {
    entries, epoch: "epoch", hasOlder: false, startCursor: null,
    agent: { id: "agent", workspaceId: "workspace", status: "idle", labels: {} },
    ...overrides,
  } as TimelinePage;
}

function fakePaseo(refetch: Refetch, list?: (options?: Parameters<ListAgents>[0]) => Promise<AgentList>): Paseo {
  return { agents: { ref: () => ({ timeline: { refetch } }), list } } as unknown as Paseo;
}

function state(agentId: string): AgentSuggestionState {
  return { agentId, workspaceId: null, status: "ready", suggestions: [], updatedAt: "", error: null };
}

test("prefills an empty composer by default and preserves an explicit opt-out", () => {
  assert.equal(nextPromptSettingsSchema.parse({}).autoFillEmptyComposer, true);
  assert.equal(nextPromptSettingsSchema.parse({ autoFillEmptyComposer: false }).autoFillEmptyComposer, false);
});

test("defaults automatic predictions to the focused agent and preserves an explicit opt-out", () => {
  assert.equal(nextPromptSettingsSchema.parse({}).onlyPredictFocusedAgent, true);
  assert.equal(nextPromptSettingsSchema.parse({ onlyPredictFocusedAgent: false }).onlyPredictFocusedAgent, false);
});

test("defaults autoPredictOnTurnEnd to false and migrates v1 settings safely while preserving custom fields", () => {
  const defaults = nextPromptSettingsSchema.parse({});
  assert.equal(defaults.autoPredictOnTurnEnd, false);
  assert.equal(nextPromptSettingsSchema.parse({ autoPredictOnTurnEnd: true }).autoPredictOnTurnEnd, true);
  assert.equal(nextPromptSettings.version, 2);

  const migratedV1 = nextPromptSettingsSchema.parse(
    nextPromptSettings.migrate?.(
      {
        enabled: true,
        autoPredictOnTurnEnd: true,
        onlyPredictFocusedAgent: false,
        autoFillEmptyComposer: false,
        backend: "openai-compatible",
        model: "custom-model",
        maxSuggestions: 2,
        apiBaseUrl: "http://127.0.0.1:9999/v1",
        apiKey: "secret-key",
        customInstruction: "keep concise",
      },
      1,
    ),
  );
  assert.deepEqual(migratedV1, {
    enabled: true,
    autoPredictOnTurnEnd: false,
    onlyPredictFocusedAgent: false,
    autoFillEmptyComposer: false,
    backend: "openai-compatible",
    model: "custom-model",
    maxSuggestions: 2,
    apiBaseUrl: "http://127.0.0.1:9999/v1",
    apiKey: "secret-key",
    customInstruction: "keep concise",
  });

  const keptV2 = nextPromptSettingsSchema.parse(
    nextPromptSettings.migrate?.({ autoPredictOnTurnEnd: true, model: "v2-model" }, 2),
  );
  assert.equal(keptV2.autoPredictOnTurnEnd, true);
  assert.equal(keptV2.model, "v2-model");
  assert.equal(nextPromptSettings.migrate?.(null, 1), null);
  assert.deepEqual(nextPromptSettings.migrate?.(["invalid"], 1), ["invalid"]);
});

test("defaults to Antigravity CLI and Gemini 4 Hydrogen Low", () => {
  const settings = nextPromptSettingsSchema.parse({});
  assert.equal(settings.backend, "antigravity-cli");
  assert.equal(settings.model, "gemini-4-hydrogen-low");
});

test("uses a single Antigravity print argument, adds low effort, prefers structured JSON, and cleans the conversation and its brain directory", async (t) => {
  const fixture = await agyFixture(t, {
    conversation_id: testConversationId,
    status: "SUCCESS",
    response: JSON.stringify({ suggestions: [{ label: "Other", prompt: "Try the other suggestion." }] }),
    structured_output: { suggestions: [suggestion] },
  }, { cleanupExitCode: 1 });
  const brainDirectory = join(fixture.agyBrainRoot, testConversationId);
  const siblingDirectory = join(fixture.agyBrainRoot, "another-conversation");
  await mkdir(brainDirectory, { recursive: true });
  await writeFile(join(brainDirectory, "artifact.txt"), "temporary");
  await mkdir(siblingDirectory);
  const result = await predictNextPrompts(
    [{ role: "user", text: "请继续检查接口。" }], { ...DEFAULT_NEXT_PROMPT_SETTINGS, model: "gemini-4-neon" },
    new AbortController().signal, { agyBinaryPath: fixture.binaryPath, agyBrainRoot: fixture.agyBrainRoot },
  );
  const calls = await fixture.calls();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args.slice(0, -1), [
    "--model", "gemini-4-neon", "--effort", "low", "--disable-slash-commands", "--output-format", "json", "--print-timeout", "25s",
  ]);
  assert.match(calls[0].args.at(-1)!, /^--print=Predict/);
  assert.match(calls[0].args.at(-1)!, /请继续检查接口。/);
  assert.deepEqual(calls[1], { cwd: calls[0].cwd, args: ["conversations", "clean", "--yes", testConversationId] });
  assert.equal(result[0].prompt, suggestion.prompt);
  await assert.rejects(access(calls[0].cwd), { code: "ENOENT" });
  await assert.rejects(access(brainDirectory), { code: "ENOENT" });
  await access(siblingDirectory);
});

test("falls back to Antigravity response text without overriding a suffixed model or accepting an ID prefix", async (t) => {
  const prefix = testConversationId.slice(0, 8);
  const fixture = await agyFixture(t, {
    conversation_id: prefix,
    status: "SUCCESS",
    response: "```json\n" + successText + "\n```",
  });
  const prefixDirectory = join(fixture.agyBrainRoot, prefix);
  await mkdir(prefixDirectory, { recursive: true });
  const result = await predictNextPrompts(
    [{ role: "user", text: "Continue." }], DEFAULT_NEXT_PROMPT_SETTINGS,
    new AbortController().signal, { agyBinaryPath: fixture.binaryPath, agyBrainRoot: fixture.agyBrainRoot },
  );
  const calls = await fixture.calls();
  assert.equal(result[0].prompt, suggestion.prompt);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args.slice(0, 3), ["--model", "gemini-4-hydrogen-low", "--disable-slash-commands"]);
  await assert.rejects(access(calls[0].cwd), { code: "ENOENT" });
  await access(prefixDirectory);
});

test("cleans an Antigravity conversation reported by a failed prediction", async (t) => {
  const fixture = await agyFixture(t, { conversation_id: testConversationId, status: "ERROR", response: "" }, { exitCode: 3 });
  await assert.rejects(predictNextPrompts(
    [{ role: "user", text: "Continue." }], DEFAULT_NEXT_PROMPT_SETTINGS,
    new AbortController().signal, { agyBinaryPath: fixture.binaryPath, agyBrainRoot: fixture.agyBrainRoot },
  ), /Antigravity CLI prediction failed/);
  const calls = await fixture.calls();
  assert.deepEqual(calls[1].args, ["conversations", "clean", "--yes", testConversationId]);
  await assert.rejects(access(calls[0].cwd), { code: "ENOENT" });
});

test("aborts an active Antigravity subprocess and removes its working directory", async (t) => {
  const fixture = await agyFixture(t, {}, { hold: true });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const result = predictNextPrompts(
    [{ role: "user", text: "Continue." }], DEFAULT_NEXT_PROMPT_SETTINGS,
    controller.signal, { agyBinaryPath: fixture.binaryPath },
  );
  const rejected = assert.rejects(result, { name: "AbortError" });
  const deadline = AbortSignal.timeout(3_000);
  let calls = await fixture.calls();
  while (!calls.length) {
    await setTimeout(10, undefined, { signal: deadline });
    calls = await fixture.calls();
  }
  controller.abort();
  await rejected;
  assert.equal((await fixture.calls()).length, 1);
  await assert.rejects(access(calls[0].cwd), { code: "ENOENT" });
});

test("stops Antigravity when it exceeds the host deadline", async (t) => {
  const fixture = await agyFixture(t, {}, { hold: true });
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (milliseconds: number) => timeout(Math.min(milliseconds, 500)));
  await assert.rejects(predictNextPrompts(
    [{ role: "user", text: "Continue." }], DEFAULT_NEXT_PROMPT_SETTINGS,
    new AbortController().signal, { agyBinaryPath: fixture.binaryPath },
  ), /Antigravity CLI prediction timed out/);
});

test("parses plain, fenced and embedded JSON, clips fields and deduplicates normalized prompts", () => {
  const payload = JSON.stringify({ suggestions: [
    { label: "", prompt: "skip" },
    { label: "好".repeat(28), prompt: "Run   Tests" },
    { label: "duplicate", prompt: "ｒｕｎ tests" },
    { label: "另一步", prompt: "Check {results}. ".repeat(50) },
    suggestion,
  ] });
  const plain = parseSuggestions(payload, 2);
  assert.equal(plain.length, 2);
  assert.equal(plain[0].label.length, 16);
  assert.equal(plain[1].prompt.length, 400);
  assert.deepEqual(parseSuggestions("Before\n```json\n" + payload + "\n```\nAfter", 2), plain);
  assert.deepEqual(parseSuggestions("Ignore {invalid}. Result: " + payload + ". Done.", 2), plain);
  assert.deepEqual(parseSuggestions("{\"suggestions\":[null,{},5]}", 3), []);
  assert.deepEqual(parseSuggestions("no JSON", 3), []);
});

test("redacts named secrets, API credentials and multiline private keys", () => {
  const secrets = [
    "bearer-secret", "password with spaces", "key-value", "flag-value",
    "key-body", "chinese-value", "truncated-key-body", "web-password",
  ];
  const value = [
    "Authorization: Bearer " + secrets[0],
    'PASSWORD="' + secrets[1] + '"',
    '"OPENAI_API_KEY": "' + secrets[2] + '"',
    "--password " + secrets[3],
    "-----BEGIN OPENSSH PRIVATE KEY-----\n" + secrets[4] + "\n-----END OPENSSH PRIVATE KEY-----",
    "密码：" + secrets[5],
    "https://user:" + secrets[7] + "@example.invalid",
    "-----BEGIN PRIVATE KEY-----\n" + secrets[6],
  ].join("\n");
  const redacted = redactSecrets("Visible text\n" + value);
  for (const secret of secrets) assert.ok(!redacted.includes(secret), secret);
  assert.match(redacted, /^Visible text/);
  assert.equal(parseSuggestions(JSON.stringify([{ label: "echo", prompt: "echo arbitrary-key" }]), 1, "arbitrary-key")[0].prompt, "echo [REDACTED]");
});

test("reads two whole turns via the SDK cursor and checks for a superseded completion", async () => {
  const cursor = { epoch: "epoch", seq: 100 };
  const calls: Parameters<Refetch>[0][] = [];
  const paseo = fakePaseo(async (options) => {
    calls.push(options);
    if (options?.direction === "before") return page([
      entry("previous", "user_message", "Earlier question"),
      entry("previous", "assistant_message", "Earlier answer"),
    ]);
    return page([
      entry("current", "user_message", "AUTH_TOKEN=secret-value"),
      entry("current", "assistant_message", "Bearer "),
      entry("current", "assistant_message", "another-secret " + "z".repeat(8_000)),
    ], { hasOlder: true, startCursor: cursor });
  });
  const signal = new AbortController().signal;
  const recent = await readRecentConversation(paseo, "agent", signal, "current");
  assert.deepEqual(calls, [
    { direction: "tail", limit: 2, wholeTurns: true },
    { direction: "before", cursor, limit: 1, wholeTurns: true },
  ]);
  assert.equal(recent?.messages.length, 4);
  const combined = recent.messages.map(({ text }) => text).join("");
  assert.ok(combined.length <= 3200);
  assert.doesNotMatch(combined, /secret-value|another-secret/);
  assert.equal(await readRecentConversation(paseo, "agent", signal, "stale"), null);
});

test("preserves the nearest user turn before two consecutive child callbacks", async () => {
  const firstCallback = "acp:child-a:final";
  const finalCallback = "acp:child-b:final";
  const cursor = { epoch: "epoch", seq: 100 };
  const paseo = fakePaseo(async (options) => {
    if (options?.direction === "before") return page([
      entry("older", "user_message", "A previous request"),
      entry("request", "user_message", "Check both builds"),
      entry("request", "assistant_message", "I started two checks"),
      entry("acp:progress:final", "assistant_message", "Checks are still running"),
    ]);
    return page([
      childFinished(firstCallback),
      entry(firstCallback, "assistant_message", "The first build passed"),
      childFinished(finalCallback),
      entry(finalCallback, "assistant_message", "Both builds passed"),
    ], { hasOlder: true, startCursor: cursor });
  });
  const recent = await readRecentConversation(paseo, "agent", new AbortController().signal, finalCallback);
  assert.equal(recent?.latestTurnHasAssistant, true);
  assert.deepEqual(recent?.messages, [
    { role: "user", text: "Check both builds" },
    { role: "assistant", text: "I started two checks" },
    { role: "assistant", text: "The first build passed" },
    { role: "assistant", text: "Both builds passed" },
  ]);
});

test("retries unsupported JSON mode and sends the configured key only in the header", async (t) => {
  const requests: { url: string; options?: RequestInit }[] = [];
  const apiKey = "arbitrary-unprefixed-key";
  t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
    requests.push({ url, options });
    if (requests.length === 1) return new Response("unsupported response_format", { status: 400 });
    return chatResponse("```json\n" + successText + "\n```");
  });
  const result = await predictNextPrompts(
    [{ role: "user", text: "Mention " + apiKey }],
    { ...DEFAULT_NEXT_PROMPT_SETTINGS, backend: "openai-compatible", apiKey, customInstruction: "API key: sample-secret" },
    new AbortController().signal,
  );
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.url, "http://127.0.0.1:18080/v1/chat/completions");
    assert.deepEqual(request.options?.headers, { "Content-Type": "application/json", Authorization: "Bearer " + apiKey });
    assert.doesNotMatch(String(request.options?.body), /arbitrary-unprefixed-key|sample-secret/);
    const [system, user] = JSON.parse(String(request.options?.body)).messages;
    assert.equal(JSON.parse(user.content).gitRemote, "unknown");
    assert.match(system.content, /gitRemote is "none", never suggest git push, pushing to a remote, or opening a remote pull request/);
    assert.match(system.content, /gitRemote is "unknown", do not suggest git push or pushing to a remote unless the conversation explicitly mentions a remote repository, a remote branch, or a pull request/);
  }
  assert.deepEqual(JSON.parse(String(requests[0].options?.body)).response_format, { type: "json_object" });
  assert.equal(JSON.parse(String(requests[1].options?.body)).response_format, undefined);
  assert.equal(result[0].prompt, suggestion.prompt);
});

test("keeps 50 most recently updated agents and pushes eviction, removal and disposal correctly", () => {
  const store = new SuggestionStore();
  const events: NextPromptEvent[] = [];
  const stop = store.subscribe((event) => events.push(event));
  for (let i = 0; i < 50; i++) store.upsert(state(String(i)));
  store.upsert(state("0"));
  store.upsert(state("50"));
  assert.equal(store.snapshot().length, 50);
  assert.equal(store.snapshot().some(({ agentId }) => agentId === "0"), true);
  assert.equal(store.snapshot().some(({ agentId }) => agentId === "1"), false);
  assert.deepEqual(events.at(-2), { kind: "remove", agentId: "1" });
  store.remove("50");
  assert.deepEqual(events.at(-1), { kind: "remove", agentId: "50" });
  stop();
  store.upsert(state("stopped"));
  assert.deepEqual(events.at(-1), { kind: "remove", agentId: "50" });
  store.dispose();
  store.upsert(state("disposed"));
  assert.deepEqual(store.snapshot(), []);
});

function startPlugin(paseo: Paseo, settings = DEFAULT_NEXT_PROMPT_SETTINGS, agentId = "agent", serverPaseo?: Paseo) {
  const hooks = new Map<string, (event: unknown, context: PluginHandlerContext) => Promise<void>>();
  const handlers = new Map<string, (input: unknown, context: unknown) => unknown>();
  const cleanup = contribute({
    paseo: serverPaseo,
    registerSettings: () => ({ read: async () => ({ status: "ready", values: settings }) }),
    handle: ({ name }: { name: string }, handler: (input: unknown, context: unknown) => unknown) => handlers.set(name, handler),
    addHook: (name: string, hook: (event: unknown, context: PluginHandlerContext) => Promise<void>) => {
      hooks.set(name, hook);
      return () => { hooks.delete(name); };
    },
  } as unknown as PluginServerContext);
  const context = { ...hookIdentity, paseo };
  const agent = { id: agentId, workspaceId: "workspace", background: false, parentAgentId: null };
  return {
    cleanup,
    refresh: (options: { workspaceId?: string | null; auto?: boolean; enqueue?: boolean; turnId?: string | null } = {}, caller = context) => handlers.get(refreshNextPromptRpc.name)!(
      refreshNextPromptRpc.input.parse({ agentId: agent.id, ...options }), caller,
    ),
    dismiss: () => handlers.get(dismissNextPromptRpc.name)!({ agentId: agent.id }, context),
    hook: (name: string, extra: object = {}) => hooks.get(name)!({ agent, turnId: "current", ...extra }, context),
    listen: (events: NextPromptEvent[], signal: AbortSignal) => handlers.get(nextPromptSubscription.name)!({}, {
      signal,
      push: async (event: NextPromptEvent) => { events.push(event); },
    }),
  };
}

test("deduplicates concurrent refreshes and cancels an older completion when a new turn starts", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const requests: { signal: RequestInit["signal"]; finish: (response: Response) => void }[] = [];
  t.mock.method(globalThis, "fetch", (_url: string, options?: RequestInit) => new Promise<Response>((finish) => {
    requests.push({ signal: options?.signal, finish });
  }));
  const paseo = fakePaseo(async () => page([entry("current", "user_message", "What next?")]));
  const plugin = startPlugin(paseo, { ...DEFAULT_NEXT_PROMPT_SETTINGS, backend: "openai-compatible", enabled: false });
  t.after(() => {
    for (const request of requests) request.finish(chatResponse());
    return plugin.cleanup();
  });
  const events: NextPromptEvent[] = [];
  const subscription = new AbortController();
  plugin.listen(events, subscription.signal);

  const first = plugin.refresh();
  const duplicate = plugin.refresh();
  await setImmediate();
  assert.equal(requests.length, 1);
  assert.deepEqual(events[0], { kind: "snapshot", items: [] });
  assert.equal(events[1]?.kind, "upsert");
  await plugin.hook("agent.turn.before");
  assert.equal(requests[0].signal?.aborted, true);
  assert.deepEqual(events.at(-1), { kind: "remove", agentId: "agent" });

  const replacement = plugin.refresh({ auto: false, turnId: "stale-manual-turn" });
  await setImmediate();
  assert.equal(requests.length, 2);
  const staleAutomatic = plugin.refresh({ auto: true, turnId: "previous" });
  requests[1].finish(chatResponse());
  assert.deepEqual(await replacement, { ok: true, error: null });
  assert.deepEqual(await staleAutomatic, { ok: false, error: null });
  // Even a backend that returns after abort must not replace the newer result.
  requests[0].finish(chatResponse(JSON.stringify([{ label: "stale", prompt: "stale" }])));
  assert.deepEqual(await first, { ok: false, error: null });
  assert.deepEqual(await duplicate, { ok: false, error: null });
  assert.equal(warn.mock.callCount(), 0);
  await setImmediate();
  const last = events.at(-1);
  assert.equal(last?.kind, "upsert");
  assert.equal(last.item.suggestions[0].prompt, suggestion.prompt);

  subscription.abort();
  const count = events.length;
  plugin.dismiss();
  await setImmediate();
  assert.equal(events.length, count);
});

test("dismiss aborts a pending timeline read without starting inference", async (t) => {
  let finishRead!: (value: TimelinePage) => void;
  const paseo = fakePaseo(() => new Promise((resolve) => { finishRead = resolve; }));
  const fetch = t.mock.method(globalThis, "fetch", async () => chatResponse());
  const plugin = startPlugin(paseo, { ...DEFAULT_NEXT_PROMPT_SETTINGS, backend: "openai-compatible" });
  t.after(plugin.cleanup);
  const result = plugin.refresh();
  await setImmediate();
  assert.deepEqual(plugin.dismiss(), { ok: true });
  assert.deepEqual(await result, { ok: false, error: null });
  finishRead(page([entry("current", "user_message", "A late timeline response")]));
  await setImmediate();
  assert.equal(fetch.mock.callCount(), 0);
});

const completed = { outcome: { kind: "completed" } };
const conversation = [
  entry("current", "user_message", "What next?"),
  entry("current", "assistant_message", "The interface is ready."),
];
const directAutomaticSettings = {
  ...DEFAULT_NEXT_PROMPT_SETTINGS, autoPredictOnTurnEnd: true, backend: "openai-compatible", onlyPredictFocusedAgent: false,
} as const;

function workspacePrediction(t: TestContext, refresh: (id: string) => Promise<{ workspaceDirectory?: string } | null>) {
  const paseo = fakePaseo(async () => page(conversation));
  Object.assign(paseo, { workspaces: { ref: (id: string) => ({ refresh: () => refresh(id) }) } });
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    requests.push(String(options.body));
    return chatResponse();
  });
  const plugin = startPlugin(paseo, directAutomaticSettings);
  t.after(plugin.cleanup);
  return {
    plugin, requests,
    async predict(options?: Parameters<typeof plugin.refresh>[0]) {
      const count = requests.length;
      assert.deepEqual(await plugin.refresh(options), { ok: true, error: null });
      assert.equal(requests.length, count + 1);
      return JSON.parse(JSON.parse(requests[count]).messages[1].content).gitRemote;
    },
  };
}

test("manual and automatic predictions send only the current workspace Git remote state", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "next-prompt-git-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { predict, requests } = workspacePrediction(t, async id => id === "workspace" ? { workspaceDirectory: cwd } : null);
  assert.equal(await predict(), "unknown");
  execFileSync("git", ["init", "-q"], { cwd });
  assert.equal(await predict(), "none");
  execFileSync("git", ["remote", "add", "private-alias", "https://example.invalid/private-repo.git"], { cwd });
  assert.equal(await predict({ auto: true, turnId: "current" }), "configured");
  assert.equal(await predict({ workspaceId: null }), "unknown");
  assert.equal(await predict({ workspaceId: "missing" }), "unknown");
  for (const request of requests) assert.doesNotMatch(request, /private-alias|example\.invalid|private-repo|next-prompt-git-/);
});

test("missing directories and failed workspace or Git reads do not block predictions", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "next-prompt-missing-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { predict } = workspacePrediction(t, async id => {
    if (id === "error") throw new Error("unavailable");
    if (id === "empty") return {};
    return { workspaceDirectory: join(cwd, "missing") };
  });
  for (const workspaceId of ["error", "empty", "missing"]) assert.equal(await predict({ workspaceId }), "unknown");
});

test("workspace lookup timeout falls back to unknown while dismissal cancels inference", async t => {
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const { plugin, predict, requests } = workspacePrediction(t, () => new Promise(() => {}));
  const canceled = plugin.refresh();
  await setImmediate();
  plugin.dismiss();
  assert.deepEqual(await canceled, { ok: false, error: null });
  assert.equal(requests.length, 0);
  const pending = predict();
  await setImmediate();
  timeout.mock.restore();
  deadline.abort();
  assert.equal(await pending, "unknown");
});

test("Git probe uses only remote names, disables prompts and locks, and times out", { timeout: 5000 }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), "next-prompt-slow-git-"));
  const path = process.env.PATH!;
  t.after(async () => {
    process.env.PATH = path;
    await rm(cwd, { recursive: true, force: true });
  });
  await writeFile(join(cwd, "git"), [
    "#!/bin/sh",
    'echo "$* $GIT_TERMINAL_PROMPT $GIT_OPTIONAL_LOCKS" > probe',
    "exec sleep 10",
  ].join("\n"), { mode: 0o700 });
  process.env.PATH = cwd + ":" + path;
  const { predict } = workspacePrediction(t, async () => ({ workspaceDirectory: cwd }));
  assert.equal(await predict(), "unknown");
  assert.equal(await readFile(join(cwd, "probe"), "utf8"), "remote 0 0\n");
});

test("debounces successful turns and cancels scheduled work on turn start, archive, close, dismiss, or disposal", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reads = 0;
  const fetch = t.mock.method(globalThis, "fetch", async () => chatResponse());
  const paseo = fakePaseo(async () => {
    reads++;
    return page(conversation);
  });
  const plugin = startPlugin(paseo, directAutomaticSettings);
  t.after(plugin.cleanup);

  await plugin.hook("agent.turn.after", { outcome: { kind: "failed" } });
  await plugin.hook("agent.turn.after", { outcome: { kind: "canceled" } });
  t.mock.timers.tick(1_500);
  await setImmediate();
  assert.equal(reads, 0);

  await plugin.hook("agent.turn.after", completed);
  t.mock.timers.tick(1_499);
  await plugin.hook("agent.turn.after", completed);
  t.mock.timers.tick(1_499);
  await setImmediate();
  assert.equal(reads, 0);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(reads, 1);
  assert.equal(fetch.mock.callCount(), 1);

  for (const cancel of [
    () => plugin.hook("agent.turn.before"),
    () => plugin.hook("agent.archive.after"),
    () => plugin.hook("agent.close.after"),
    plugin.dismiss,
    plugin.cleanup,
  ]) {
    await plugin.hook("agent.turn.after", completed);
    await cancel();
    t.mock.timers.tick(1_500);
    await setImmediate();
    assert.equal(reads, 1);
  }
});

test("skips automatic prediction for excluded agents, background work, and turns without an assistant reply", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agent = page([]).agent!;
  let timeline = page(conversation);
  const fetch = t.mock.method(globalThis, "fetch", async () => chatResponse());
  const plugin = startPlugin(fakePaseo(async () => timeline), directAutomaticSettings);
  t.after(plugin.cleanup);
  for (const candidate of [
    ...["paseo.parent-agent-id", "paseo.parent-server-id", "paseo-team-manager.role", "paseo.schedule-id",
      "paseo.schedule-run", "observatory.role"].map((label) => page(conversation, { agent: { ...agent, labels: { [label]: "" } } })),
    page(conversation, { agent: null }),
    page(conversation, { agent: { ...agent, archivedAt: "2026-12-04" } }),
    page(conversation, { agent: { ...agent, status: "closed" } }),
    page(conversation, { agent: { ...agent, background: true } }),
    page(conversation, { agent: { ...agent, internal: true } }),
    page(conversation, { agent: { ...agent, backgroundWork: { count: 1 } } }),
    page([conversation[0]]),
    page([entry("previous", "assistant_message", "Earlier reply"), childFinished("current")]),
    page([entry("previous", "assistant_message", "Earlier reply"), entry("current", "assistant_message", " \n ")]),
  ]) {
    timeline = candidate;
    await plugin.hook("agent.turn.after", completed);
    t.mock.timers.tick(1_500);
    await setImmediate();
    assert.equal(fetch.mock.callCount(), 0);
  }
});

test("allows the final assistant reply after child callbacks even without a loaded user message", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fetch = t.mock.method(globalThis, "fetch", async () => chatResponse());
  const paseo = fakePaseo(async () => page([
    childFinished("acp:child-a:final"),
    entry("acp:child-a:final", "assistant_message", "The first build passed"),
    childFinished("current"),
    entry("current", "assistant_message", "Both builds passed"),
  ]));
  const plugin = startPlugin(paseo, directAutomaticSettings);
  t.after(plugin.cleanup);
  await plugin.hook("agent.turn.after", completed);
  t.mock.timers.tick(1_500);
  await setImmediate();
  assert.equal(fetch.mock.callCount(), 1);
});

test("skips automatic prediction for running and initializing direct children across agent list pages", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const agent = page([]).agent!;
  const fetch = t.mock.method(globalThis, "fetch", async () => chatResponse());
  let child: { status: "running" | "initializing" | "idle"; parentAgentId?: string; labels?: Record<string, string> };
  const cursors: (string | undefined)[] = [];
  const paseo = fakePaseo(async () => page(conversation), async (options) => {
    assert.equal(options?.includeBackground, true);
    const cursor = options?.page?.cursor;
    cursors.push(cursor);
    return {
      requestId: "list",
      entries: cursor ? [{ agent: { ...agent, id: "child", ...child } }] : [
        { agent: { ...agent, status: "running", labels: { "paseo.parent-agent-id": "agent" } } },
        { agent: { ...agent, id: "unrelated", status: "running", labels: { "paseo.parent-agent-id": "another" } } },
      ],
      pageInfo: { nextCursor: cursor ? null : "next", prevCursor: null, hasMore: !cursor },
    } as AgentList;
  });
  const plugin = startPlugin(paseo, directAutomaticSettings);
  t.after(plugin.cleanup);
  for (const candidate of [
    { status: "running", parentAgentId: "agent" },
    { status: "initializing", labels: { "paseo.parent-agent-id": "agent" } },
    { status: "idle", parentAgentId: "agent" },
  ] as const) {
    child = candidate;
    await plugin.hook("agent.turn.after", completed);
    t.mock.timers.tick(1_500);
    await setImmediate();
    assert.equal(fetch.mock.callCount(), child.status === "idle" ? 1 : 0);
  }
  assert.deepEqual(cursors, [undefined, "next", undefined, "next", undefined, "next"]);
});

test("broadcasts focused eligibility without caching or predicting, then predicts on refresh", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const info = t.mock.method(console, "info", () => {});
  const fetch = t.mock.method(globalThis, "fetch", async () => chatResponse());
  const agentId = "12345678-agent-id-suffix";
  const turnId = "abcdef01-turn-id-suffix";
  const agent = { ...page([]).agent!, id: agentId };
  const paseo = fakePaseo(async () => page([
    entry(turnId, "user_message", "Private timeline text"),
    entry(turnId, "assistant_message", "Private assistant reply"),
  ], { agent }), async () => { throw new Error("Agent list unavailable"); });
  const plugin = startPlugin(paseo, { ...DEFAULT_NEXT_PROMPT_SETTINGS, autoPredictOnTurnEnd: true, backend: "openai-compatible" }, agentId);
  t.after(plugin.cleanup);
  const events: NextPromptEvent[] = [];
  const firstSubscription = new AbortController();
  plugin.listen(events, firstSubscription.signal);
  await plugin.hook("agent.turn.after", { turnId, outcome: { kind: "failed", error: { message: "Private hook error" } } });
  await plugin.hook("agent.turn.after", { ...completed, turnId });
  t.mock.timers.tick(1_500);
  await setImmediate();
  assert.deepEqual(events, [
    { kind: "snapshot", items: [] },
    { kind: "eligible", agentId, workspaceId: "workspace", turnId },
  ]);
  assert.equal(fetch.mock.callCount(), 0);

  const newSubscriber: NextPromptEvent[] = [];
  plugin.listen(newSubscriber, new AbortController().signal);
  await setImmediate();
  assert.deepEqual(newSubscriber, [{ kind: "snapshot", items: [] }]);
  assert.deepEqual(await plugin.refresh({ auto: true, turnId }), { ok: true, error: null });
  await setImmediate();
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(events.flatMap((event) => event.kind === "upsert" ? [event.item.status] : []), ["loading", "ready"]);
  firstSubscription.abort();
  await plugin.cleanup();
  const records = info.mock.calls.map(({ arguments: [prefix, line] }) => {
    assert.equal(prefix, "[next-prompt]");
    assert.doesNotMatch(line, /[\r\n]|Private|agent-id-suffix|turn-id-suffix/);
    assert.ok(!line.includes(suggestion.label));
    assert.ok(!line.includes(suggestion.prompt));
    return JSON.parse(line);
  });
  const agentPrefix = "12345678";
  const turnPrefix = "abcdef01";
  assert.deepEqual(records, [
    { event: "subscription.open", subscribers: 1 },
    { event: "turn.after", agent: agentPrefix, turnId: turnPrefix, outcome: "failed", skipped: "outcome-not-completed" },
    { event: "turn.after", agent: agentPrefix, turnId: turnPrefix, outcome: "completed" },
    { event: "eligible", agent: agentPrefix, turnId: turnPrefix, subscribers: 1 },
    { event: "subscription.open", subscribers: 2 },
    { event: "rpc.refresh", agent: agentPrefix, turnId: turnPrefix, auto: true },
    { event: "predict.start", agent: agentPrefix, backend: "openai-compatible", model: DEFAULT_NEXT_PROMPT_SETTINGS.model },
    { event: "predict.ready", agent: agentPrefix, count: 1, ms: records[7].ms },
    { event: "subscription.close", subscribers: 1 },
    { event: "subscription.close", subscribers: 0 },
  ]);
  assert.ok(Number.isInteger(records[7].ms) && records[7].ms >= 0);
});

test("normalizes a missing hook turn ID to null before broadcasting eligibility", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const plugin = startPlugin(fakePaseo(async () => page(conversation)), {
    ...DEFAULT_NEXT_PROMPT_SETTINGS,
    autoPredictOnTurnEnd: true,
  });
  t.after(plugin.cleanup);
  const events: NextPromptEvent[] = [];
  plugin.listen(events, new AbortController().signal);
  await plugin.hook("agent.turn.after", { ...completed, turnId: undefined });
  t.mock.timers.tick(1_500);
  await setImmediate();
  assert.deepEqual(events.at(-1), { kind: "eligible", agentId: "agent", workspaceId: "workspace", turnId: null });
});

test("skips automatic prediction pre-timer for excluded labels, internal/background/child agents, and default-off settings while keeping manual refresh working", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let timelineReads = 0;
  let settingsReads = 0;
  let settingsListener: ((state: { status: "ready"; values: typeof DEFAULT_NEXT_PROMPT_SETTINGS }) => void) | undefined;
  const hooks = new Map<string, (event: unknown, context: PluginHandlerContext) => Promise<void>>();
  const handlers = new Map<string, (input: unknown, context: unknown) => unknown>();
  let currentSettings = { ...DEFAULT_NEXT_PROMPT_SETTINGS, backend: "openai-compatible" as const };
  const fetch = t.mock.method(globalThis, "fetch", async () => chatResponse());
  const paseo = fakePaseo(async () => {
    timelineReads++;
    return page(conversation);
  });

  const cleanup = contribute({
    registerSettings: () => ({
      read: async () => {
        settingsReads++;
        return { status: "ready" as const, values: currentSettings };
      },
      subscribe: (listener: (state: { status: "ready"; values: typeof DEFAULT_NEXT_PROMPT_SETTINGS }) => void) => {
        settingsListener = listener;
        return () => { settingsListener = undefined; };
      },
    }),
    handle: ({ name }: { name: string }, handler: (input: unknown, context: unknown) => unknown) => handlers.set(name, handler),
    addHook: (name: string, hook: (event: unknown, context: PluginHandlerContext) => Promise<void>) => {
      hooks.set(name, hook);
      return () => { hooks.delete(name); };
    },
  } as unknown as PluginServerContext);
  t.after(cleanup);
  await setImmediate();
  const initialSettingsReads = settingsReads;

  const turnAfter = hooks.get("agent.turn.after")!;
  const baseAgent = { id: "agent", workspaceId: "workspace", background: false, parentAgentId: null };

  await turnAfter({ agent: baseAgent, turnId: "t1", ...completed }, { paseo } as PluginHandlerContext);
  t.mock.timers.tick(2_000);
  await setImmediate();
  assert.equal(timelineReads, 0);
  assert.equal(settingsReads, initialSettingsReads);
  assert.equal(fetch.mock.callCount(), 0);

  const manualResult = await handlers.get(refreshNextPromptRpc.name)!(
    refreshNextPromptRpc.input.parse({ agentId: "agent" }),
    { paseo },
  );
  assert.deepEqual(manualResult, { ok: true, error: null });
  assert.equal(fetch.mock.callCount(), 1);

  currentSettings = { ...currentSettings, autoPredictOnTurnEnd: true, onlyPredictFocusedAgent: false };
  settingsListener?.({ status: "ready", values: currentSettings });
  const readsBeforeGuards = timelineReads;
  const settingsBeforeGuards = settingsReads;

  for (const guardedAgent of [
    { ...baseAgent, background: true },
    { ...baseAgent, internal: true },
    { ...baseAgent, parentAgentId: "parent-1" },
    { ...baseAgent, labels: { "paseo-plus.factory-run": "run-1" } },
    { ...baseAgent, labels: { "paseo.schedule-id": "sched-1" } },
    { ...baseAgent, labels: { "paseo.parent-agent-id": "parent-1" } },
    { ...baseAgent, labels: { "observatory.role": "observer" } },
  ]) {
    await turnAfter({ agent: guardedAgent, turnId: "t2", ...completed }, { paseo } as PluginHandlerContext);
  }
  t.mock.timers.tick(2_000);
  await setImmediate();
  assert.equal(timelineReads, readsBeforeGuards);
  assert.equal(settingsReads, settingsBeforeGuards);
  assert.equal(fetch.mock.callCount(), 1);
});

test("revalidates deferred automatic refreshes and silently skips stale or busy sessions", async (t) => {
  const agent = page([]).agent!;
  let timeline = page(conversation);
  let childRunning = false;
  const fetch = t.mock.method(globalThis, "fetch", async () => chatResponse());
  const warn = t.mock.method(console, "warn", () => {});
  const info = t.mock.method(console, "info", () => {});
  const paseo = fakePaseo(async () => timeline, async () => ({
    requestId: "list",
    entries: childRunning ? [{
      agent: { ...agent, id: "child", status: "running", labels: { "paseo.parent-agent-id": "agent" } },
    }] : [],
    pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
  }) as unknown as AgentList);
  const settings = { ...DEFAULT_NEXT_PROMPT_SETTINGS, autoPredictOnTurnEnd: true, backend: "openai-compatible" as const };
  const plugin = startPlugin(paseo, settings);
  t.after(plugin.cleanup);
  const events: NextPromptEvent[] = [];
  plugin.listen(events, new AbortController().signal);

  const options = { auto: true, turnId: "current" };
  const canceled = { ok: false, error: null };
  for (const nextTimeline of [
    page([entry("new-turn", "assistant_message", "A newer reply")]),
    page(conversation, { agent: null }),
    page(conversation, { agent: { ...agent, status: "running" } }),
    page(conversation, { agent: { ...agent, status: "initializing" } }),
    page(conversation, { agent: { ...agent, activeTurn: { turnId: "current", startedAt: null } } }),
    page(conversation, { agent: { ...agent, backgroundWork: { count: 1 } } }),
    page(conversation, { agent: { ...agent, labels: { "observatory.role": "observer" } } }),
    page([childFinished("current")]),
  ]) {
    timeline = nextTimeline;
    assert.deepEqual(await plugin.refresh(options), canceled);
  }
  timeline = page(conversation);
  childRunning = true;
  assert.deepEqual(await plugin.refresh(options), canceled);
  childRunning = false;
  settings.enabled = false;
  assert.deepEqual(await plugin.refresh(options), canceled);
  settings.enabled = true;
  settings.autoPredictOnTurnEnd = false;
  assert.deepEqual(await plugin.refresh(options), canceled);
  assert.deepEqual(events, [{ kind: "snapshot", items: [] }]);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(warn.mock.callCount(), 0);
  const skips = info.mock.calls.map(({ arguments: [, line] }) => JSON.parse(line))
    .filter(({ event }) => event === "skip");
  assert.deepEqual(skips, [
    "no-recent", "agent-ineligible", "agent-busy", "agent-busy", "agent-busy", "background-work",
    "excluded-label", "no-assistant-reply", "active-child", "settings-disabled", "settings-disabled",
  ].map((reason) => ({ event: "skip", agent: "agent", source: "rpc", reason })));

  settings.autoPredictOnTurnEnd = true;
  const results = await Promise.all([plugin.refresh(options), plugin.refresh(options)]);
  assert.deepEqual(results, [{ ok: true, error: null }, { ok: true, error: null }]);
  assert.equal(fetch.mock.callCount(), 1);
  await setImmediate();
  assert.deepEqual(events.slice(1).map((event) => event.kind === "upsert" ? event.item.status : event.kind), ["loading", "ready"]);
});

test("logs a sanitized summary for genuine prediction failures", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const info = t.mock.method(console, "info", () => {});
  const apiKey = "unprefixed-api-key";
  t.mock.method(globalThis, "fetch", async () => new Response("sensitive provider response", { status: 500 }));
  const plugin = startPlugin(fakePaseo(async () => page(conversation)), {
    ...directAutomaticSettings, apiKey, model: `provider/${apiKey}`,
  });
  t.after(plugin.cleanup);
  const events: NextPromptEvent[] = [];
  plugin.listen(events, new AbortController().signal);
  const error = "Prediction endpoint returned HTTP 500.";
  assert.deepEqual(await plugin.refresh({ auto: true, turnId: "current" }), { ok: false, error });
  await setImmediate();
  assert.deepEqual(warn.mock.calls.map(({ arguments: args }) => args), [
    ["[Next Prompt] Prediction failed", JSON.stringify({ agent: "agent", error })],
  ]);
  const records = info.mock.calls.map(({ arguments: [, line] }) => JSON.parse(line));
  assert.deepEqual(records.at(-1), { event: "predict.start", agent: "agent", backend: "openai-compatible", model: "[redacted]" });
  assert.deepEqual(events.slice(1).map((event) => event.kind === "upsert" ? event.item.status : event.kind), ["loading", "error"]);
});

test("predicts directly with focus-only disabled and aborts active automatic requests on archive or close", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const requests: { signal: RequestInit["signal"]; finish: (response: Response) => void }[] = [];
  t.mock.method(globalThis, "fetch", (_url: string, options?: RequestInit) => new Promise<Response>((finish) => {
    requests.push({ signal: options?.signal, finish });
  }));
  const plugin = startPlugin(fakePaseo(async () => page(conversation)), directAutomaticSettings);
  t.after(() => {
    for (const request of requests) request.finish(chatResponse());
    return plugin.cleanup();
  });
  const events: NextPromptEvent[] = [];
  plugin.listen(events, new AbortController().signal);
  await plugin.hook("agent.turn.after", completed);
  t.mock.timers.tick(1_500);
  await setImmediate();
  assert.equal(requests.length, 1);
  requests[0].finish(chatResponse());
  await setImmediate();
  assert.deepEqual(events.slice(1).map((event) => event.kind === "upsert" ? event.item.status : event.kind), ["loading", "ready"]);

  for (const hook of ["agent.archive.after", "agent.close.after"]) {
    await plugin.hook("agent.turn.after", completed);
    t.mock.timers.tick(1_500);
    await setImmediate();
    const request = requests.at(-1)!;
    assert.equal(request.signal?.aborted, false);
    await plugin.hook(hook);
    assert.equal(request.signal?.aborted, true);
    request.finish(chatResponse());
  }
  assert.equal(requests.length, 3);
});

test("plain compatibility probe sends a single prompt, fixed temperature and effort", async (t) => {
  const calls: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)));
    return chatResponse("1, 2, 3");
  });
  const settings = { ...DEFAULT_NEXT_PROMPT_SETTINGS, backend: "openai-compatible" as const, model: "probe-model" };
  assert.equal(await runPlainCompletion("integers only", settings, "medium", new AbortController().signal), "1, 2, 3");
  assert.deepEqual(calls, [{
    model: "probe-model", temperature: 1, reasoning_effort: "medium", messages: [{ role: "user", content: "integers only" }],
  }]);
});

test("plain compatibility probe falls back on 400/422 by dropping reasoning_effort then temperature", async (t) => {
  const calls: unknown[] = [];
  const statuses = [400, 422, 200];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)));
    const status = statuses.shift() ?? 200;
    return status === 200
      ? chatResponse("4, 5, 6")
      : new Response("unsupported", { status });
  });
  const settings = { ...DEFAULT_NEXT_PROMPT_SETTINGS, backend: "openai-compatible" as const, model: "plain-model" };
  assert.equal(await runPlainCompletion("integers only", settings, "high", new AbortController().signal), "4, 5, 6");
  assert.deepEqual(calls, [
    { model: "plain-model", temperature: 1, reasoning_effort: "high", messages: [{ role: "user", content: "integers only" }] },
    { model: "plain-model", temperature: 1, messages: [{ role: "user", content: "integers only" }] },
    { model: "plain-model", messages: [{ role: "user", content: "integers only" }] },
  ]);
});

test("plain Antigravity probe applies effort and cleans its isolated conversation", async (t) => {
  const fake = await agyFixture(t, { conversation_id: testConversationId, status: "SUCCESS", response: "1, 2, 3" });
  const brain = join(fake.agyBrainRoot, testConversationId);
  await mkdir(brain, { recursive: true });
  const settings = { ...DEFAULT_NEXT_PROMPT_SETTINGS, backend: "antigravity-cli" as const, model: "example-low" };
  const result = await runPlainCompletion("integers only", settings, "high", new AbortController().signal, {
    agyBinaryPath: fake.binaryPath, agyBrainRoot: fake.agyBrainRoot,
  });
  assert.equal(result, "1, 2, 3");
  const [request, cleanup] = await fake.calls();
  assert.deepEqual(request.args.slice(0, 4), ["--model", "example", "--effort", "high"]);
  assert.ok(!request.args.includes("--json-schema"));
  assert.deepEqual(cleanup.args, ["conversations", "clean", "--yes", testConversationId]);
  await assert.rejects(access(request.cwd), { code: "ENOENT" });
  await assert.rejects(access(brain), { code: "ENOENT" });
});

test("factory updates skip automatic predictions but allow explicit requests", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => chatResponse());
  const paseo = fakePaseo(async () => page([
    entry("current", "user_message", "[软件工厂｜阻塞] runId=abc (v10)"),
    entry("current", "assistant_message", "Checking"),
  ]));
  const plugin = startPlugin(paseo, directAutomaticSettings);
  t.after(plugin.cleanup);
  assert.deepEqual(await plugin.refresh({ auto: true, turnId: "current" }), { ok: false, error: null });
  assert.equal(fetch.mock.callCount(), 0);
  await plugin.refresh({ auto: false });
  assert.equal(fetch.mock.callCount(), 1);
});

test("focused enqueue consumes one ticket, reads on demand and cancels on the next turn", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reads = 0;
  let signal: RequestInit["signal"];
  const fetch = t.mock.method(globalThis, "fetch", (_url: string, options?: RequestInit) =>
    new Promise<Response>((_, reject) => {
      signal = options?.signal;
      signal?.addEventListener("abort", () => reject(new Error("aborted")));
    }));
  const plugin = startPlugin(fakePaseo(async () => { reads++; return page(conversation); }),
    { ...directAutomaticSettings, onlyPredictFocusedAgent: true });
  t.after(plugin.cleanup);
  const events: NextPromptEvent[] = [];
  plugin.listen(events, new AbortController().signal);
  await plugin.hook("agent.turn.after", completed);
  t.mock.timers.tick(1500);
  await setImmediate();
  assert.equal(reads, 0);
  const request = { auto: true, enqueue: true, turnId: "current" };
  assert.deepEqual(await plugin.refresh(request), { ok: true, error: null });
  assert.deepEqual(await plugin.refresh(request), { ok: false, error: null });
  await setImmediate();
  assert.equal(reads, 1);
  assert.equal(fetch.mock.callCount(), 1);
  await plugin.hook("agent.turn.before");
  assert.equal(signal?.aborted, true);
  await setImmediate();
  assert.equal(events.at(-1)?.kind, "remove");
  await plugin.hook("agent.turn.after", completed);
  t.mock.timers.tick(1500);
  await setImmediate();
  plugin.dismiss();
  assert.deepEqual(await plugin.refresh(request), { ok: false, error: null });
});

test("automatic suggestions skip decisions beyond context limit and Bot schedules", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => chatResponse());
  const choices = '\n```choices\n{"options":[{"label":"A"},{"label":"B"}]}\n```';
  for (const [question, reply] of [["choose", "x".repeat(5000) + choices], ["[paseo-plus:bot-schedule]\ncheck", "ok"],
    ["choose", "请选择\n| 方案 | 内容 |\n|---|---|\n| A：计划 | 甲 |\n| B：执行 | 乙 |"]]) {
    const plugin = startPlugin(fakePaseo(async () => page([
      entry("current", "user_message", question), entry("current", "assistant_message", reply),
    ])), directAutomaticSettings);
    t.after(plugin.cleanup);
    assert.deepEqual(await plugin.refresh({ auto: true, turnId: "current" }), { ok: false, error: null });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("adoption logs only aggregate counts for exact next sends", async t => {
  const info = t.mock.method(console, "info", () => {});
  t.mock.method(globalThis, "fetch", async () => chatResponse());
  let timeline = page(conversation);
  const plugin = startPlugin(fakePaseo(async () => timeline), directAutomaticSettings);
  t.after(plugin.cleanup);
  for (const text of [suggestion.prompt, "different"]) {
    await plugin.refresh();
    timeline = page([entry("next", "user_message", text), entry("next", "assistant_message", "done")]);
    await plugin.hook("agent.turn.before", { turnId: "next" });
    await plugin.refresh({ auto: true, turnId: "next" });
    await setImmediate();
  }
  const metrics = info.mock.calls.map(({ arguments: [, line] }) => JSON.parse(line)).filter(x => x.event === "adoption");
  assert.deepEqual(metrics, [
    { event: "adoption", accepted: 1, resolved: 1, percent: 100 },
    { event: "adoption", accepted: 1, resolved: 2, percent: 50 },
  ]);
});

for (const focused of [false, true]) {
  test("automatic prediction survives caller disposal for " + (focused ? "focused enqueue" : "delayed hook"), async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const fetch = t.mock.method(globalThis, "fetch", async () => chatResponse());
    const warn = t.mock.method(console, "warn", () => {});
    const reads = t.mock.fn(async () => page(conversation));
    const hook = Proxy.revocable(fakePaseo(reads), {});
    const plugin = startPlugin(hook.proxy, { ...directAutomaticSettings, onlyPredictFocusedAgent: focused },
      "agent", fakePaseo(reads));
    t.after(plugin.cleanup);
    const events: NextPromptEvent[] = [];
    plugin.listen(events, new AbortController().signal);
    await plugin.hook("agent.turn.after", completed);
    hook.revoke();
    t.mock.timers.tick(1500);
    await setImmediate();
    if (focused) {
      assert.equal(events.at(-1)?.kind, "eligible");
      const rpc = Proxy.revocable(fakePaseo(reads), {});
      const ack = plugin.refresh({ auto: true, enqueue: true, turnId: "current" }, { ...hookIdentity, paseo: rpc.proxy });
      rpc.revoke();
      assert.deepEqual(ack, { ok: true, error: null });
      await setImmediate();
    }
    assert.equal(reads.mock.callCount(), 1);
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(warn.mock.callCount(), 0);
    assert.deepEqual(events.flatMap(e => e.kind === "upsert" ? [e.item.status] : []), ["loading", "ready"]);
  });
}

test("awaited requests stay caller-scoped and log only a sanitized preflight cause", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  const apiKey = "custom-credential";
  const caller = fakePaseo(async () => {
    throw new Error("Caller-scoped context.paseo expired " + apiKey +
      " token=hidden Bearer private https://example.test/private Authorization: Basic confidential\nsecond line");
  });
  const plugin = startPlugin(caller, { ...directAutomaticSettings, apiKey }, "agent", fakePaseo(async () => page([])));
  t.after(plugin.cleanup);
  const events: NextPromptEvent[] = [];
  plugin.listen(events, new AbortController().signal);
  assert.deepEqual(await plugin.refresh({ auto: true, turnId: "current" }), { ok: false, error: null });
  await setImmediate();
  assert.deepEqual(events.map(e => e.kind), ["snapshot"]);
  const error = "Could not generate next prompt suggestions.";
  assert.deepEqual(await plugin.refresh(), { ok: false, error });
  await setImmediate();
  const last = events.at(-1);
  assert.ok(last?.kind === "upsert" && last.item.status === "error" && last.item.error === error);
  assert.equal(warn.mock.callCount(), 2);
  for (const call of warn.mock.calls) {
    const line = call.arguments[1];
    assert.match(line, /Caller-scoped context\.paseo expired/);
    assert.doesNotMatch(line, /custom-credential|hidden|private|confidential|second line/);
  }
});

test("late focus cannot start expired work and fresh enqueue delivers ready via subscription", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const fetch = t.mock.method(globalThis, "fetch", async () => chatResponse());
  const plugin = startPlugin(fakePaseo(async () => page(conversation)),
    { ...directAutomaticSettings, onlyPredictFocusedAgent: true });
  t.after(plugin.cleanup);
  const events: NextPromptEvent[] = [];
  plugin.listen(events, new AbortController().signal);
  const request = { auto: true, enqueue: true, turnId: "current" };
  for (const expired of [true, false]) {
    await plugin.hook("agent.turn.after", completed);
    t.mock.timers.tick(1500);
    await setImmediate();
    if (expired) t.mock.timers.tick(15 * 60_000 + 1);
    assert.deepEqual(await plugin.refresh(request), { ok: !expired, error: null });
    await setImmediate();
    assert.equal(fetch.mock.callCount(), expired ? 0 : 1);
  }
  assert.deepEqual(events.flatMap(e => e.kind === "upsert" ? [e.item.status] : []), ["loading", "ready"]);
});

test("three misses throttle automatic predictions until expiry or manual refresh", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const fetch = t.mock.method(globalThis, "fetch", async () => chatResponse());
  let timeline = page(conversation);
  let reads = 0;
  const plugin = startPlugin(fakePaseo(async () => { reads++; return timeline; }), directAutomaticSettings);
  t.after(plugin.cleanup);
  const next = async (turnId: string, text: string) => {
    await plugin.hook("agent.turn.before", { turnId });
    timeline = page([entry(turnId, "user_message", text), entry(turnId, "assistant_message", "reply")]);
    return plugin.refresh({ auto: true, turnId });
  };
  await plugin.refresh({ auto: true, turnId: "current" });
  await next("1", "unrelated");
  await next("2", suggestion.prompt);
  await next("3", "other");
  await next("4", "other");
  assert.equal(fetch.mock.callCount(), 5);
  assert.deepEqual(await next("5", "other"), { ok: false, error: null });
  const before = reads;
  t.mock.timers.tick(599999);
  await next("6", "other");
  assert.equal(reads, before);
  t.mock.timers.tick(1);
  assert.deepEqual(await next("7", "other"), { ok: true, error: null });
  await next("8", "other");
  await next("9", "other");
  assert.deepEqual(await next("10", "other"), { ok: false, error: null });
  assert.deepEqual(await plugin.refresh(), { ok: true, error: null });
});
