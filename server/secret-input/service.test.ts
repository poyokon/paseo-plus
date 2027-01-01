import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentToolContext, PluginHookAgent } from "@getpaseo/plugin/server";

const sourceDir = new URL("../../", import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (
      context.parentURL?.startsWith(sourceDir) &&
      !context.parentURL.includes("/node_modules/") &&
      specifier.startsWith(".") &&
      !specifier.endsWith(".ts")
    ) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});
const { testNotifications } = await import("../../test-support/plugin-context");

const [
  { createSecretAgentTools, registerSecretInput, SECRET_INPUT_PROMPT_MARKER },
  { SecretVault },
  { SECRET_INPUT_SETTINGS_ID, secretInputSettings },
] = await Promise.all([
  import("./service"),
  import("./vault"),
  import("../../shared/secret-input"),
]);

function approveRequests(vault: InstanceType<typeof SecretVault>, agentId: string) {
  return vault.subscribe(agentId, ({ pending }) => {
    if (pending) assert.equal(vault.decide(agentId, pending.id, true), true);
  });
}

function createToolContext(agentId: string, cwd: string): AgentToolContext {
  const agent: PluginHookAgent = {
    id: agentId,
    workspaceId: "ws-1",
    parentAgentId: null,
    provider: "test",
    cwd,
    title: "Test Agent",
    background: false,
    metadata: {},
  };
  return {
    agent,
    paseo: {} as AgentToolContext["paseo"],
    notifications: testNotifications,
    signal: new AbortController().signal,
  };
}

test("agent tools execute blind env/stdin commands with automatic stdout/stderr redaction", async () => {
  const workdir = await mkdtemp(join(tmpdir(), "paseo-secret-service-test-"));
  const vault = new SecretVault({
    tempRootDir: join(workdir, "ephemeral"),
    sweepIntervalMs: 0,
  });

  try {
    const tools = new Map(createSecretAgentTools(vault).map((tool) => [tool.name, tool]));
    const ctx = createToolContext("agent-exec", workdir);
    approveRequests(vault, "agent-exec");

    const created = vault.create({
      agentId: "agent-exec",
      label: "Bitwarden Login",
      kind: "credentials",
      fields: [
        { name: "username", value: "ops@example.com" },
        { name: "password", value: "UltraSecret!2026" },
      ],
      ttlSeconds: 900,
      oneTime: false,
      allowPlaintextRead: false,
    });

    const listTool = tools.get("paseo_secret_list");
    assert.ok(listTool);
    const listResult = await listTool.execute({}, ctx);
    assert.equal(listResult.isError, undefined);
    assert.equal((listResult.text ?? "").includes("UltraSecret!2026"), false);
    assert.ok((listResult.text ?? "").includes(created.secret.id));

    const execTool = tools.get("paseo_secret_exec");
    assert.ok(execTool);
    const execResult = await execTool.execute(
      {
        command: process.execPath,
        args: [
          "-e",
          `const fs = require("node:fs");
           const stdin = fs.readFileSync(0, "utf8");
           const pw = process.env.BW_PASS;
           if (pw !== "UltraSecret!2026" || stdin !== "ops@example.com:UltraSecret!2026") process.exit(2);
           console.log("leaked=" + pw + " b64=" + Buffer.from(pw).toString("base64"));
           console.error("err=" + encodeURIComponent(pw));`,
        ],
        env: {
          BW_PASS: `{{secret:${created.secret.id}.password}}`,
        },
        stdin: `{{secret:${created.secret.id}.username}}:{{secret:${created.secret.id}.password}}`,
        timeoutMs: 10_000,
      },
      ctx,
    );

    assert.equal(execResult.isError, false);
    assert.equal((execResult.text ?? "").includes("UltraSecret!2026"), false);
    assert.equal(
      (execResult.text ?? "").includes(Buffer.from("UltraSecret!2026").toString("base64")),
      false,
    );
    assert.ok((execResult.text ?? "").includes("[REDACTED]"));
    const structured = execResult.structuredContent as {
      exitCode: number | null;
      redactedCount: number;
    };
    assert.equal(structured.exitCode, 0);
    assert.ok(structured.redactedCount >= 3);

    const readTool = tools.get("paseo_secret_read");
    assert.ok(readTool);
    const denied = await readTool.execute({ secretId: created.secret.id }, ctx);
    assert.equal(denied.isError, true);
    assert.match(denied.text ?? "", /Plaintext read is disabled/);
  } finally {
    await vault.dispose();
    await rm(workdir, { recursive: true, force: true });
  }
});

test("paseo_secret_write_file and paseo_secret_materialize keep plaintext out of tool results", async () => {
  const workdir = await mkdtemp(join(tmpdir(), "paseo-secret-files-test-"));
  const vault = new SecretVault({
    tempRootDir: join(workdir, "ephemeral"),
    sweepIntervalMs: 0,
  });

  try {
    const tools = new Map(createSecretAgentTools(vault).map((tool) => [tool.name, tool]));
    const ctx = createToolContext("agent-files", workdir);
    approveRequests(vault, "agent-files");

    const oneTimeSecret = vault.create({
      agentId: "agent-files",
      label: "API Key",
      kind: "token",
      fields: [{ name: "value", value: "tok_live_secret_98765" }],
      ttlSeconds: 900,
      oneTime: true,
      allowPlaintextRead: false,
    });

    const writeTool = tools.get("paseo_secret_write_file");
    assert.ok(writeTool);
    const firstWrite = await writeTool.execute(
      {
        path: ".env.secret",
        content: `API_TOKEN={{secret:${oneTimeSecret.secret.id}}}\n`,
        mode: 0o600,
        overwrite: false,
      },
      ctx,
    );
    assert.equal(firstWrite.isError, undefined);
    assert.equal((firstWrite.text ?? "").includes("tok_live_secret_98765"), false);

    const writtenPath = join(workdir, ".env.secret");
    assert.equal(await readFile(writtenPath, "utf8"), "API_TOKEN=tok_live_secret_98765\n");
    assert.equal((await stat(writtenPath)).mode & 0o777, 0o600);

    const secondSecret = vault.create({
      agentId: "agent-files",
      label: "Second Key",
      kind: "token",
      fields: [{ name: "value", value: "tok_second_54321" }],
      ttlSeconds: 900,
      oneTime: true,
      allowPlaintextRead: false,
    });

    const collision = await writeTool.execute(
      {
        path: ".env.secret",
        content: `API_TOKEN={{secret:${secondSecret.secret.id}}}\n`,
        mode: 0o600,
        overwrite: false,
      },
      ctx,
    );
    assert.equal(collision.isError, true);
    assert.equal(vault.list("agent-files").secrets.length, 1);

    const materializeTool = tools.get("paseo_secret_materialize");
    assert.ok(materializeTool);
    const matResult = await materializeTool.execute(
      { secretId: secondSecret.secret.id, ttlSeconds: 60 },
      ctx,
    );
    assert.equal(matResult.isError, undefined);
    assert.equal((matResult.text ?? "").includes("tok_second_54321"), false);
    const matStructured = matResult.structuredContent as { path: string };
    assert.equal(await readFile(matStructured.path, "utf8"), "tok_second_54321");

    await vault.dispose();
    await assert.rejects(() => access(matStructured.path));
  } finally {
    await vault.dispose();
    await rm(workdir, { recursive: true, force: true });
  }
});

test("registerSecretInput wires hooks idempotently and purges secrets on agent close/archive", async () => {
  const hooks = new Map<string, (payload: unknown, context: unknown) => Promise<unknown>>();
  const rpcs = new Map<string, (input: unknown, context: unknown) => unknown>();
  const registeredSettingsIds: string[] = [];
  let settingsState: { status: "ready"; revision: string; values: { enabled: boolean } } | { status: "invalid"; revision: string; error: string } = {
    status: "ready",
    revision: "rev-1",
    values: { enabled: true },
  };

  const fakeServer = {
    registerSettings(definition: { id: string }) {
      registeredSettingsIds.push(definition.id);
      return {
        read: async () => settingsState,
        subscribe: () => () => {},
      };
    },
    handle(contract: { name: string }, handler: (input: unknown, context: unknown) => unknown) {
      rpcs.set(contract.name, handler);
      return () => {
        rpcs.delete(contract.name);
      };
    },
    addHook(name: string, handler: (payload: unknown, context: unknown) => Promise<unknown>) {
      hooks.set(name, handler);
      return () => {
        hooks.delete(name);
      };
    },
  };

  assert.deepEqual(secretInputSettings.schema.parse({}), { enabled: false });

  const cleanup = registerSecretInput(fakeServer as never, { sweepIntervalMs: 0 });
  try {
    assert.deepEqual(registeredSettingsIds, [SECRET_INPUT_SETTINGS_ID]);
    const openHook = hooks.get("agent.open.before");
    const closeHook = hooks.get("agent.close.after");
    const createHandler = rpcs.get("secret-input.create");
    const listHandler = rpcs.get("secret-input.list");
    assert.ok(openHook && closeHook && createHandler && listHandler);

    const historyRes = await openHook(
      {
        request: {
          agentId: "a1",
          workspaceId: "w1",
          provider: "test",
          cwd: "/tmp",
          reason: "resume",
          purpose: "history",
          title: null,
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      {},
    );
    assert.equal(historyRes, undefined);

    const openRes = (await openHook(
      {
        request: {
          agentId: "a1",
          workspaceId: "w1",
          provider: "test",
          cwd: "/tmp",
          reason: "create",
          purpose: "interactive",
          title: null,
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      {},
    )) as { appendSystemPrompt?: string[]; tools: Array<{ name: string }> };

    assert.equal(openRes.tools.length, 6);
    assert.equal(await openHook({ request: openRes }, {}), undefined);
    assert.equal(await openHook({ request: { background: true, tools: [] } }, {}), undefined);
    assert.equal(await openHook({
      request: {
        purpose: "interactive",
        background: false,
        labels: { "paseo-plus.factory-run": "run-1" },
        tools: [],
      },
    }, {}), undefined);
    assert.equal(await openHook({ request: { capabilities: { tools: false }, tools: [] } }, {}), undefined);
    const limited = await openHook({
      request: { tools: [], capabilities: { tools: true, disabledTools: ["paseo_secret_exec"], appendSystemPrompt: false } },
    }, {}) as typeof openRes;
    assert.equal(limited.tools.length, 5);
    assert.ok(!limited.tools.some((tool) => tool.name === "paseo_secret_exec"));
    assert.equal(limited.appendSystemPrompt, undefined);
    assert.ok(openRes.appendSystemPrompt?.some((chunk) => chunk.includes(SECRET_INPUT_PROMPT_MARKER)));
    assert.ok(
      openRes.appendSystemPrompt?.some((chunk) =>
        chunk.includes("Never probe paseo_secret_list during read-only diagnostics or after unrelated authentication failures."),
      ),
    );
    const listTool = openRes.tools.find((item) => item.name === "paseo_secret_list") as
      import("@getpaseo/plugin/server").AgentToolDefinition;
    assert.match(listTool.description, /do not probe during read-only diagnostics or after unrelated authentication failures/i);

    createHandler(
      {
        agentId: "a1",
        label: "Temp",
        kind: "token",
        fields: [{ name: "value", value: "ephemeral-123" }],
        ttlSeconds: 900,
        oneTime: false,
        allowPlaintextRead: false,
      },
      {},
    );
    const beforeClose = listHandler({ agentId: "a1" }, {}) as { secrets: unknown[] };
    assert.equal(beforeClose.secrets.length, 1);

    const decision = rpcs.get("secret-input.decide")!;
    const watch = rpcs.get("secret-input.watch")!;
    const watchSignal = new AbortController();
    const pending: string[] = [];
    watch({ agentId: "a1" }, {
      signal: watchSignal.signal,
      push(snapshot: { pending: { id: string } | null }) {
        if (snapshot.pending) pending.push(snapshot.pending.id);
        assert.ok(!JSON.stringify(snapshot).includes("ephemeral-123"));
      },
    });
    const secret = beforeClose.secrets[0] as { id: string };
    const tool = openRes.tools.find((item) => item.name === "paseo_secret_materialize") as
      import("@getpaseo/plugin/server").AgentToolDefinition;
    const ctx = createToolContext("a1", tmpdir());
    const makeFile = () => tool.execute({ secretId: secret.id, ttlSeconds: 60 }, ctx);
    const denied = makeFile();
    assert.equal(pending.length, 1);
    assert.deepEqual(decision({ agentId: "a1", id: pending[0], approve: false }, {}), { accepted: true });
    assert.equal((await denied).isError, true);
    const accepted = makeFile();
    assert.equal(pending.length, 2);
    assert.deepEqual(decision({ agentId: "a1", id: pending[1], approve: true }, {}), { accepted: true });
    const path = ((await accepted).structuredContent as { path: string }).path;
    await access(path);
    watchSignal.abort();
    await closeHook({ agent: { id: "a1" } }, {});
    await assert.rejects(access(path));
    await hooks.get("agent.archive.after")!({ agent: { id: "a1" } }, {});
    const afterClose = listHandler({ agentId: "a1" }, {}) as { secrets: unknown[] };
    assert.equal(afterClose.secrets.length, 0);
  } finally {
    await cleanup();
  }
});

test("command and file tools require a valid reference and one matching decision from this session", async (t) => {
  const workdir = await mkdtemp(join(tmpdir(), "paseo-confirm-test-"));
  const vault = new SecretVault({ sweepIntervalMs: 0 });
  t.after(async () => { await vault.dispose(); await rm(workdir, { recursive: true, force: true }); });
  const ctx = createToolContext("a", workdir);
  const { secret } = vault.create({
    agentId: "a", label: "test", kind: "token", fields: [{ name: "value", value: "sample-value" }],
    ttlSeconds: 900, oneTime: true, allowPlaintextRead: false,
  });
  const ref = `{{secret:${secret.id}}}`;
  const tools = new Map(createSecretAgentTools(vault).map((tool) => [tool.name, tool]));
  const exec = tools.get("paseo_secret_exec")!;
  const write = tools.get("paseo_secret_write_file")!;
  const cmd = { command: process.execPath, args: ["-e", "process.exit(0)"], timeoutMs: 5000 };
  assert.equal((await exec.execute(cmd, ctx)).isError, true);
  assert.equal((await exec.execute({ ...cmd, args: [ref] }, ctx)).isError, true);
  assert.equal((await exec.execute({ ...cmd, stdin: ref }, createToolContext("b", workdir))).isError, true);
  const file = { path: "out", content: ref, mode: 0o600, overwrite: false };
  assert.equal((await write.execute({ ...file, content: "no reference" }, ctx)).isError, true);
  assert.equal(write.input.safeParse({ ...file, mode: 0o644 }).success, false);
  assert.equal(vault.list("a").pending, null);
  const pendingRun = exec.execute({ ...cmd, env: { SAMPLE: ref } }, ctx);
  const request = vault.list("a").pending!;
  assert.equal(request.action, "exec");
  assert.ok(request.preview.includes(ref));
  assert.ok(!request.preview.includes("sample-value"));
  assert.equal(vault.list("b").pending, null);
  assert.equal(vault.decide("b", request.id, true), false);
  assert.equal(vault.decide("a", "other", true), false);
  assert.equal(vault.decide("a", request.id, false), true);
  assert.equal(vault.decide("a", request.id, true), false);
  assert.equal((await pendingRun).isError, true);
  assert.equal(vault.list("a").secrets[0].useCount, 0);

  const writing = write.execute(file, ctx);
  await new Promise<void>((resolve) => {
    const stop = vault.subscribe("a", ({ pending }) => {
      if (pending) queueMicrotask(() => { stop(); resolve(); });
    });
  });
  const pending = vault.list("a").pending!;
  await writeFile(join(workdir, "out"), "keep");
  assert.equal(vault.decide("a", pending.id, true), true);
  assert.equal((await writing).isError, true);
  assert.equal(await readFile(join(workdir, "out"), "utf8"), "keep");
  assert.equal(vault.list("a").secrets.length, 1);
});

test("a user decision is invalidated by cancellation, timeout, revocation or session close", async (t) => {
  let now = 1_700_000_000_000;
  const vault = new SecretVault({ now: () => now, sweepIntervalMs: 0 });
  t.after(() => vault.dispose());
  const create = () => vault.create({
    agentId: "a", label: "demo", kind: "token", fields: [{ name: "value", value: "fake" }],
    ttlSeconds: 900, oneTime: false, allowPlaintextRead: false,
  }).secret;
  for (const action of ["abort", "timeout", "revoke", "close", "unload"]) {
    const secret = create();
    const signal = new AbortController();
    const ref = `{{secret:${secret.id}}}`;
    const wait = assert.rejects(vault.requestUse("a", "exec", { stdin: ref }, [ref], signal.signal), /not approved/);
    const id = vault.list("a").pending!.id;
    if (action === "abort") signal.abort();
    if (action === "timeout") now += 121_000;
    if (action === "revoke") await vault.revoke("a", secret.id);
    if (action === "close") await vault.revokeAll("a");
    if (action === "unload") await vault.dispose();
    assert.equal(vault.decide("a", id, true), false);
    await wait;
    assert.equal(vault.list("a").pending, null);
  }
});

test("command output omits truncated streams and never inherits unrelated daemon secrets", async (t) => {
  const vault = new SecretVault({ sweepIntervalMs: 0 });
  t.after(() => vault.dispose());
  const envName = "PASEO_PLUS_TEST_PRIVATE_PROCESS_VALUE";
  const original = process.env[envName];
  process.env[envName] = "daemon-only";
  t.after(() => {
    if (original === undefined) delete process.env[envName];
    else process.env[envName] = original;
  });
  const ctx = createToolContext("a", tmpdir());
  const { secret } = vault.create({
    agentId: "a", label: "test", kind: "token", fields: [{ name: "value", value: "example-value" }],
    ttlSeconds: 900, oneTime: true, allowPlaintextRead: false,
  });
  approveRequests(vault, "a");
  const exec = createSecretAgentTools(vault).find((tool) => tool.name === "paseo_secret_exec")!;
  const result = await exec.execute({
    command: process.execPath,
    args: ["-e", `if (process.env.${envName}) process.exit(1); process.stdout.write("x".repeat(65532) + process.env.SAMPLE);`],
    env: { SAMPLE: `{{secret:${secret.id}}}` }, timeoutMs: 5000,
  }, ctx);
  assert.equal(result.isError, false);
  assert.equal((result.structuredContent as { stdout: string }).stdout, "[output omitted]");
});

test("registerSecretInput gates injection on settings.enabled or active secrets, enforces session exclusions, and skips Codex resume prompt duplication", async () => {
  const hooks = new Map<string, (payload: unknown, context: unknown) => Promise<unknown>>();
  const rpcs = new Map<string, (input: unknown, context: unknown) => unknown>();
  let settingsEnabled = false;

  const fakeServer = {
    registerSettings() {
      return {
        read: async () => ({
          status: "ready" as const,
          revision: "rev-1",
          values: { enabled: settingsEnabled },
        }),
        subscribe: () => () => {},
      };
    },
    handle(contract: { name: string }, handler: (input: unknown, context: unknown) => unknown) {
      rpcs.set(contract.name, handler);
      return () => {
        rpcs.delete(contract.name);
      };
    },
    addHook(name: string, handler: (payload: unknown, context: unknown) => Promise<unknown>) {
      hooks.set(name, handler);
      return () => {
        hooks.delete(name);
      };
    },
  };

  const makeReq = (overrides: Record<string, unknown> = {}) => ({
    agentId: "agent-1",
    workspaceId: "ws-1",
    provider: "codex",
    cwd: "/tmp",
    reason: "create",
    purpose: "interactive",
    title: null,
    background: false,
    labels: {},
    metadata: {},
    tools: [],
    env: {},
    mcpServers: {},
    ...overrides,
  });

  const cleanup = registerSecretInput(fakeServer as never, { sweepIntervalMs: 0 });
  try {
    const openHook = hooks.get("agent.open.before")!;
    const createHandler = rpcs.get("secret-input.create")!;

    assert.equal(await openHook({ request: makeReq() }, {}), undefined);

    createHandler(
      {
        agentId: "agent-1",
        label: "Deploy Token",
        kind: "token",
        fields: [{ name: "value", value: "tok_active_123" }],
        ttlSeconds: 900,
        oneTime: false,
        allowPlaintextRead: false,
      },
      {},
    );

    const activeSecretRes = (await openHook({ request: makeReq({ agentId: "agent-1" }) }, {})) as {
      tools: Array<{ name: string }>;
      appendSystemPrompt?: string[];
    };
    assert.ok(activeSecretRes);
    assert.equal(activeSecretRes.tools.length, 6);
    assert.ok(activeSecretRes.appendSystemPrompt?.some((chunk) => chunk.includes(SECRET_INPUT_PROMPT_MARKER)));
    assert.equal(await openHook({ request: makeReq({ agentId: "agent-other" }) }, {}), undefined);

    settingsEnabled = true;

    const excludedCases = [
      makeReq({ purpose: "history" }),
      makeReq({ background: true }),
      makeReq({ internal: true }),
      makeReq({ parentAgentId: "parent-1" }),
      makeReq({ labels: { "paseo.parent-agent-id": "parent-1" } }),
      makeReq({ labels: { "paseo.parent-server-id": "srv-1" } }),
      makeReq({ labels: { "paseo-team-manager.role": "worker" } }),
      makeReq({ labels: { "paseo-plus.factory-run": "run-1" } }),
      makeReq({ labels: { "paseo.schedule-id": "sched-1" } }),
      makeReq({ labels: { "paseo.schedule-run": "srun-1" } }),
      makeReq({ labels: { "observatory.role": "auditor" } }),
    ];
    for (const req of excludedCases) {
      assert.equal(await openHook({ request: req }, {}), undefined);
    }

    for (const provider of ["codex", "codex/gpt-5"]) {
      const codexResume = (await openHook(
        { request: makeReq({ agentId: "agent-2", provider, reason: "resume" }) },
        {},
      )) as { tools: Array<{ name: string }>; appendSystemPrompt?: string[] };
      assert.ok(codexResume);
      assert.equal(codexResume.tools.length, 6);
      assert.equal(codexResume.appendSystemPrompt, undefined);
    }

    const antigravityResume = (await openHook(
      { request: makeReq({ agentId: "agent-3", provider: "antigravity", reason: "resume" }) },
      {},
    )) as { tools: Array<{ name: string }>; appendSystemPrompt?: string[] };
    assert.ok(antigravityResume);
    assert.equal(antigravityResume.tools.length, 6);
    assert.ok(antigravityResume.appendSystemPrompt?.some((chunk) => chunk.includes(SECRET_INPUT_PROMPT_MARKER)));
  } finally {
    await cleanup();
  }
});

test("registerSecretInput tracks toolsReady across opens/closes and broadcasts active/pending summaries via watchActiveSecretsSub", async () => {
  const hooks = new Map<string, (payload: unknown, context: unknown) => Promise<unknown>>();
  const rpcs = new Map<string, (input: unknown, context: unknown) => unknown>();
  let settingsEnabled = false;

  const fakeServer = {
    registerSettings() {
      return {
        read: async () => ({
          status: "ready" as const,
          revision: "rev-1",
          values: { enabled: settingsEnabled },
        }),
        subscribe: () => () => {},
      };
    },
    handle(contract: { name: string }, handler: (input: unknown, context: unknown) => unknown) {
      rpcs.set(contract.name, handler);
      return () => {
        rpcs.delete(contract.name);
      };
    },
    addHook(name: string, handler: (payload: unknown, context: unknown) => Promise<unknown>) {
      hooks.set(name, handler);
      return () => {
        hooks.delete(name);
      };
    },
  };

  const cleanup = registerSecretInput(fakeServer as never, { sweepIntervalMs: 0 });
  try {
    const openHook = hooks.get("agent.open.before")!;
    const closeHook = hooks.get("agent.close.after")!;
    const createHandler = rpcs.get("secret-input.create")!;
    const listHandler = rpcs.get("secret-input.list")!;
    const decideHandler = rpcs.get("secret-input.decide")!;
    const revokeAllHandler = rpcs.get("secret-input.revoke-all")!;
    const watchSession = rpcs.get("secret-input.watch")!;
    const watchActive = rpcs.get("secret-input.watch-active")!;

    const activeEvents: Array<{ agents: Array<{ agentId: string; count: number; hasPending: boolean }> }> = [];
    const activeSignal = new AbortController();
    watchActive({}, {
      signal: activeSignal.signal,
      push(snapshot: { agents: Array<{ agentId: string; count: number; hasPending: boolean }> }) {
        activeEvents.push(snapshot);
      },
    });
    assert.deepEqual(activeEvents.at(-1), { agents: [] });

    const sessionEvents: Array<{ toolsReady?: boolean }> = [];
    const sessionSignal = new AbortController();
    watchSession({ agentId: "a1" }, {
      signal: sessionSignal.signal,
      push(snapshot: { toolsReady?: boolean }) {
        sessionEvents.push(snapshot);
      },
    });
    assert.equal(sessionEvents.at(-1)?.toolsReady, false);

    assert.equal((listHandler({ agentId: "a1" }, {}) as { toolsReady?: boolean }).toolsReady, false);

    settingsEnabled = true;
    const openRes = (await openHook(
      {
        request: {
          agentId: "a1",
          workspaceId: "ws-1",
          provider: "codex",
          cwd: "/tmp",
          reason: "refresh",
          purpose: "interactive",
          title: null,
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      {},
    )) as { tools: import("@getpaseo/plugin/server").AgentToolDefinition[] };
    assert.equal(openRes.tools.length, 6);
    assert.equal(sessionEvents.at(-1)?.toolsReady, true);
    assert.equal((listHandler({ agentId: "a1" }, {}) as { toolsReady?: boolean }).toolsReady, true);

    await openHook(
      {
        request: {
          agentId: "a1",
          workspaceId: "ws-1",
          provider: "codex",
          cwd: "/tmp",
          reason: "resume",
          purpose: "history",
          title: null,
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          env: {},
          mcpServers: {},
        },
      },
      {},
    );
    assert.equal((listHandler({ agentId: "a1" }, {}) as { toolsReady?: boolean }).toolsReady, true);

    const created = createHandler(
      {
        agentId: "a1",
        label: "Token",
        kind: "token",
        fields: [{ name: "value", value: "tok-123" }],
        ttlSeconds: 900,
        oneTime: false,
        allowPlaintextRead: false,
      },
      {},
    ) as { secret: { id: string } };
    assert.deepEqual(activeEvents.at(-1), {
      agents: [{ agentId: "a1", count: 1, hasPending: false }],
    });

    const materializeTool = openRes.tools.find((t) => t.name === "paseo_secret_materialize")!;
    const pendingCall = materializeTool.execute(
      { secretId: created.secret.id, ttlSeconds: 60 },
      createToolContext("a1", tmpdir()),
    );
    assert.deepEqual(activeEvents.at(-1), {
      agents: [{ agentId: "a1", count: 1, hasPending: true }],
    });

    const pendingId = (listHandler({ agentId: "a1" }, {}) as { pending: { id: string } }).pending.id;
    assert.deepEqual(decideHandler({ agentId: "a1", id: pendingId, approve: false }, {}), { accepted: true });
    assert.equal((await pendingCall).isError, true);
    assert.deepEqual(activeEvents.at(-1), {
      agents: [{ agentId: "a1", count: 1, hasPending: false }],
    });

    await revokeAllHandler({ agentId: "a1" }, {});
    assert.deepEqual(activeEvents.at(-1), { agents: [] });

    const requestTool = openRes.tools.find(t => t.name === "paseo_credential_request")!;
    const requestCall = requestTool.execute(intent, createToolContext("a1", tmpdir()));
    assert.deepEqual(activeEvents.at(-1), { agents: [{ agentId: "a1", count: 0, hasPending: true }] });
    const { request } = listHandler({ agentId: "a1" }, {}) as { request: { id: string } };
    assert.equal(await rpcs.get(answerCredential.name)!({
      agentId: "a1", requestId: request.id, action: "reject",
    }, {}), "rejected");
    await requestCall;
    assert.deepEqual(activeEvents.at(-1), { agents: [] });

    await closeHook({ agent: { id: "a1" } }, {});
    assert.equal(sessionEvents.at(-1)?.toolsReady, false);

    sessionSignal.abort();
    activeSignal.abort();
  } finally {
    await cleanup();
  }
});

const { credentialRequests } = await import("./requests");
const { answerCredential } = await import("../../shared/vaultwarden");
const intent = { action: "use", kind: "apiKey", name: "Test key", purpose: "Read build status" } as const;
const itemId = "9ad67c18-974c-40d3-b96b-0bc1cb566761";
const approval = { agentId: "a", itemId, session: "a".repeat(64), action: "use" as const };
const testRow = { type: 1, id: itemId, name: "Test key", reprompt: 0,
  login: { username: "API Key", password: "synthetic-private-value" }, organizationId: null };

function requestFixture(t: import("node:test").TestContext, lifetime = 120000) {
  const vault = new SecretVault({ sweepIntervalMs: 0 });
  const calls: string[] = [];
  const requests = credentialRequests(vault, {
    async use(token, task) {
      assert.equal(token, approval.session);
      return task(async args => {
        calls.push(args.join(" "));
        return testRow;
      });
    },
  }, () => {}, lifetime);
  t.after(async () => { requests.dispose(); await vault.dispose(); });
  return { requests, vault, calls };
}

test("vault requests require live session scope, explicit selection and a second operation decision", async t => {
  const { requests, vault, calls } = requestFixture(t);
  const context = createToolContext("a", ".");
  const pending = requests.tool.execute(intent, context);
  const requestId = requests.get("a")!.id;
  const input = { ...approval, requestId };
  assert.equal((await requests.tool.execute(intent, context)).isError, true);
  assert.equal(await requests.answer({ ...input, agentId: "b" }), "expired");
  assert.equal(await requests.answer({ ...input, requestId: itemId }), "expired");
  assert.deepEqual(calls, []);
  const first = requests.answer(input);
  assert.equal(await requests.answer(input), "expired");
  assert.equal(await first, "authorized");
  const result = await pending;
  assert.ok(!JSON.stringify(result).includes(testRow.login.password));
  assert.ok(!JSON.stringify(result).includes(approval.session));
  const { reference } = result.structuredContent as { reference: string };
  const secret = vault.list("a").secrets[0];
  assert.equal(secret.oneTime, true);
  assert.equal(secret.allowPlaintextRead, false);
  assert.equal(Date.parse(secret.expiresAt!) - Date.parse(secret.createdAt), 300000);
  assert.throws(() => vault.readPlaintextOnce("a", secret.id));
  assert.throws(() => vault.resolveBatch("b", [reference]));
  const operation = vault.requestUse("a", "exec", { command: "demo" }, [reference], context.signal);
  const decision = vault.list("a").pending!;
  assert.ok(decision);
  assert.equal(vault.decide("b", decision.id, true), false);
  assert.equal(vault.decide("a", decision.id, false), true);
  await assert.rejects(operation);
  assert.equal(await requests.answer(input), "expired");
});

test("save returns only the verified receipt, never grants use, and cannot be replayed", async t => {
  const { requests, vault, calls } = requestFixture(t);
  const context = createToolContext("a", ".");
  const pending = requests.tool.execute({ ...intent, action: "save" }, context);
  const requestId = requests.get("a")!.id;
  const input = answerCredential.input.parse({ agentId: "a", action: "save", requestId,
    login: { session: approval.session, name: testRow.name, ...testRow.login, site: "", target: null } });
  assert.equal(await requests.answer({ ...approval, requestId }), "expired");
  assert.equal(await requests.answer(input), "saved");
  assert.equal(await requests.answer(input), "expired");
  assert.deepEqual((await pending).structuredContent, { status: "saved", itemId });
  assert.equal(calls.filter(cmd => cmd === "create item").length, 1);
  assert.deepEqual(vault.list("a").secrets, []);
});

test("reject, cancel, expire, close and malformed public metadata never access the vault", async t => {
  const { requests, vault, calls } = requestFixture(t, 35);
  const context = createToolContext("a", ".");
  for (const bad of [{ site: "invalid" }, { password: "forbidden" }, { site: "https://a:b@example.org" }, { name: "a\nb" }])
    assert.equal((await requests.tool.execute({ ...intent, ...bad }, context)).isError, true);
  for (const action of ["reject", "abort", "close", "expire"]) {
    const signal = new AbortController();
    const pending = requests.tool.execute(intent, { ...context, signal: signal.signal });
    const requestId = requests.get("a")!.id;
    if (action === "reject") await requests.answer({ action, requestId, agentId: "a" });
    if (action === "abort") signal.abort();
    if (action === "close") requests.cancel("a");
    assert.ok((await pending).isError);
    assert.equal(await requests.answer({ ...approval, requestId }), "expired");
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(vault.list("a").secrets, []);
});
