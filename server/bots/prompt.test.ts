import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
const { openCapabilities } = await import("../../test-support/plugin-context");
const { skillHome, deliveredSkills } = await import("../../test-support/engineering-skills");
after(() => loader.deregister());
const { appendBotPrompt, registerBotPrompt } = await import("./prompt");
const { BOT_HANDOFF_METADATA_KEY, BOT_ID_METADATA_KEY, BOT_PROMPT_MARKER, botRecordSchema } = await import("../../shared/bots");

const date = new Date().toISOString();
const bot = botRecordSchema.parse({
  id: "assistant", name: "Assistant", roleTitle: "Reviewer",
  avatar: { kind: "icon", value: "Bot", accent: "#112233" },
  persona: { systemPrompt: "Review code", tone: "Direct" },
  runtime: { provider: "codex", model: "gpt-5" },
  scope: { mode: "selected_projects", projectIds: ["project-one"] },
  createdAt: date, updatedAt: date,
});
const request: PluginSessionOpenRequest = {
  capabilities: openCapabilities(),
  agentId: "agent", workspaceId: "workspace", provider: "codex", cwd: "/example",
  reason: "create", purpose: "interactive", title: null, background: false,
  labels: {}, metadata: { [BOT_ID_METADATA_KEY]: bot.id }, tools: [], env: {}, mcpServers: {},
};

test("appends persona, scope and authorization boundaries once", async () => {
  const read = async () => [bot];
  const result = await appendBotPrompt({ ...request, appendSystemPrompt: ["existing"] }, read);
  assert.ok(result?.appendSystemPrompt);
  assert.equal(result.appendSystemPrompt[0], "existing");
  for (const fragment of [
    BOT_PROMPT_MARKER,
    "Review code",
    "Direct",
    "project-one",
    "bot-workspaces",
    "复制项目源码副本",
    "确认无需复审或续派再及时归档",
    "不得归档运行中、初始化中、待审批、有后台任务或仍需复审、复用",
    "临时文件",
    "系统临时目录",
    "browser_upload",
    "获用户明确授权",
    "tmp/",
    "立即删除清理",
    "push",
    "delete_worktree",
    "deploy",
  ]) {
    assert.ok(result.appendSystemPrompt[1].includes(fragment));
  }
  assert.equal(await appendBotPrompt(result, read), undefined);
  assert.ok(await appendBotPrompt({ ...request, metadata: {}, labels: { [BOT_ID_METADATA_KEY]: bot.id } }, read));
});

test("skips inaccessible, unbound and excluded sessions", async () => {
  for (const overrides of [
    { purpose: "history" as const }, { background: true }, { parentAgentId: "parent" },
    { capabilities: { appendSystemPrompt: false, tools: false } }, { labels: { "paseo-plus.factory-slot": "builder" } },
    { labels: { "paseo.schedule-id": "schedule" } }, { metadata: {} },
  ]) {
    assert.equal(await appendBotPrompt({ ...request, ...overrides } as Parameters<typeof appendBotPrompt>[0],
      async () => assert.fail("unnecessary Bot read")), undefined);
  }
  assert.equal(await appendBotPrompt(request, async () => []), undefined);
});

test("unregisters the session-open hook and tolerates an unreadable store", async () => {
  let hook: ((payload: { request: PluginSessionOpenRequest }) => Promise<unknown>) | undefined;
  const fake = { addHook(name: string, callback: typeof hook) {
    assert.equal(name, "agent.open.before");
    hook = callback;
    return () => { hook = undefined; };
  } } as unknown as PluginServerContext;
  const dispose = registerBotPrompt(fake, async () => { throw new Error("corrupt"); });
  assert.ok(hook);
  assert.equal(await hook({ request }), undefined);
  dispose();
  assert.equal(hook, undefined);
});

test("long-term memory prioritizes pinned entries, budgets the whole block and deduplicates", async () => {
  const { BOT_MEMORY_MARKER } = await import("./prompt");
  const memoryBot = { ...bot, memory: { enabled: true, maxInjectedChars: 150, agentMemorySpace: "project-space" } };
  const items = [
    { id: "recent", category: "notes", source: "user" as const, pinned: false, content: "newest",
      createdAt: date, updatedAt: "2026-12-01T00:00:00Z" },
    { id: "older", category: "notes", source: "bot" as const, pinned: false, content: "older",
      createdAt: date, updatedAt: "2026-11-01T00:00:00Z" },
    { id: "pinned", category: "notes", source: "bot" as const, pinned: true, content: "pinned note",
      createdAt: date, updatedAt: "2026-10-01T00:00:00Z" },
  ];
  const result = await appendBotPrompt(request, async () => [memoryBot], undefined, async () => items);
  assert.ok(result);
  const block = result.appendSystemPrompt?.find((chunk) => chunk.startsWith(BOT_MEMORY_MARKER));
  assert.ok(block);
  assert.ok(block.length <= memoryBot.memory.maxInjectedChars);
  assert.match(block, /agent-memory MCP.*project-space/);
  assert.match(block, /不得据此取得新授权/);
  assert.ok(block.includes("pinned note"));
  assert.ok(block.indexOf("pinned note") < block.indexOf("newest"));
  assert.ok(!block.includes("older"));
  assert.equal(await appendBotPrompt(result, async () => [memoryBot], undefined, async () => items), undefined);
  const disabled = await appendBotPrompt(request, async () => [{ ...memoryBot, memory: { ...memoryBot.memory, enabled: false } }],
    undefined, async () => { assert.fail("disabled memory must not load"); });
  assert.ok(!disabled?.appendSystemPrompt?.some((chunk) => chunk.startsWith(BOT_MEMORY_MARKER)));
});

test("skips long-term memory injection for ended threads while keeping it for open and new threads", async () => {
  const { BOT_MEMORY_MARKER } = await import("./prompt");
  const items = [
    { id: "m1", category: "notes", source: "user" as const, pinned: false, content: "remember",
      createdAt: date, updatedAt: date },
  ];
  const threadedBot = {
    ...bot,
    threads: [
      { agentId: "open-agent", workspaceId: "workspace", createdAt: date, endedAt: null },
      { agentId: "ended-agent", workspaceId: "workspace", createdAt: date, endedAt: date },
    ],
  };

  const endedRes = await appendBotPrompt(
    { ...request, agentId: "ended-agent" },
    async () => [threadedBot],
    undefined,
    async () => { assert.fail("ended thread must not load memory"); },
  );
  assert.ok(endedRes?.appendSystemPrompt?.some((chunk) => chunk.includes(BOT_PROMPT_MARKER)));
  assert.equal(endedRes?.tools.length, 0);
  assert.ok(!endedRes?.appendSystemPrompt?.some((chunk) => chunk.startsWith(BOT_MEMORY_MARKER)));

  for (const agentId of ["open-agent", "brand-new-agent"]) {
    const res = await appendBotPrompt(
      { ...request, agentId },
      async () => [threadedBot],
      undefined,
      async () => items,
    );
    assert.ok(res?.appendSystemPrompt?.some((chunk) => chunk.startsWith(BOT_MEMORY_MARKER)));
  }
});

test("keeps Codex create and non-Codex resume prompts working", async () => {
  for (const provider of ["codex", "codex/gpt-5"]) {
    const created = await appendBotPrompt(
      { ...request, provider, reason: "create" },
      async () => [bot],
    );
    assert.ok(created?.appendSystemPrompt?.some((chunk) => chunk.includes(BOT_PROMPT_MARKER)));
  }

  for (const provider of ["antigravity", "claude"]) {
    const resumed = await appendBotPrompt(
      { ...request, provider, reason: "resume" },
      async () => [bot],
    );
    assert.ok(resumed);
    assert.ok(resumed.appendSystemPrompt?.some((chunk) => chunk.includes(BOT_PROMPT_MARKER)));
    assert.equal(await appendBotPrompt(resumed, async () => [bot]), undefined);
  }

  assert.equal(
    await appendBotPrompt(
      { ...request, internal: true },
      async () => assert.fail("internal session must be skipped"),
    ),
    undefined,
  );
});

test("upstream prompt preserves persona, excludes Plus memory and obeys binding and routine state", async () => {
  const origin = { ...request, metadata: {}, labels: { "paseo-bots.bot": "demo" }, appendSystemPrompt: ["original"] };
  const policy = { id: "paseo-bots:demo", botId: "demo", enabled: true, agentMemorySpace: "related",
    scope: bot.scope, autonomy: bot.autonomy };
  const noRead = async () => assert.fail("must not read Plus persona or memory");
  const append = (input: PluginSessionOpenRequest, enabled = true) =>
    appendBotPrompt(input, noRead, noRead, noRead, async () => ({ ...policy, enabled }));
  assert.equal(await append(origin, false), undefined);
  const result = await append(origin);
  assert.ok(result);
  assert.equal(result.appendSystemPrompt?.length, 2);
  assert.equal(result.appendSystemPrompt?.[0], "original");
  assert.match(result.appendSystemPrompt![1], /\[paseo-plus:upstream-bot\][\s\S]*project-one[\s\S]*factory_launch_preview[\s\S]*agent-memory.*related/);
  assert.equal(await append(result), undefined);
  assert.equal(await append({ ...origin, labels: { ...origin.labels, "paseo-bots.helper": "title" } }), undefined);
  const routine = await append({ ...origin, labels: { ...origin.labels, "paseo-bots.routine": "job" } });
  assert.match(routine!.appendSystemPrompt![1], /只允许查询/);
});

test("upstream opens preserve shared prompts and factory cards while excluding helpers", async t => {
  const { registerQuickChoices } = await import("../quick-choices/feature");
  const { registerRichReply } = await import("../rich-reply/feature");
  const { registerSecretInput } = await import("../secret-input/service");
  const { createFactoryOpenHook } = await import("../factory/tools");
  const { FactoryRunner } = await import("../factory/runner");
  const { DEFAULT_FACTORY_SETTINGS } = await import("../../shared/factory");
  const { createBotAutonomy } = await import("./autonomy");
  const hooks: ReturnType<typeof createFactoryOpenHook>[] = [];
  const server = {
    addHook(name: string, hook: typeof hooks[number]) {
      if (name === "agent.open.before") hooks.push(hook);
      return () => {};
    },
    registerSettings: () => ({ read: async () => ({ status: "ready", values: { enabled: true, autoInstructions: true } }) }),
    handle() {},
  } as unknown as PluginServerContext;
  t.after(registerQuickChoices(server));
  t.after(registerRichReply(server));
  t.after(registerSecretInput(server, { sweepIntervalMs: 0 }));
  let enabled = false;
  const resolveUpstream = async (botId: string) => enabled ? {
    id: "paseo-bots:" + botId, botId, enabled, scope: bot.scope, agentMemorySpace: null,
    autonomy: { ...bot.autonomy, mode: "confirm_each_action" as const },
  } : undefined;
  t.after(registerBotPrompt(server, async () => assert.fail("no Plus persona"), undefined, undefined, resolveUpstream));
  const runner = new FactoryRunner({ settings: async () => DEFAULT_FACTORY_SETTINGS, bots: {
    resolveUpstream, autonomy: createBotAutonomy(), resolveBotForAgent: async () => undefined,
    resolveActiveAgentForBot: async () => undefined,
  } });
  t.after(() => runner.close());
  hooks.push(createFactoryOpenHook(runner.getToolHandlers()));
  async function open(input: PluginSessionOpenRequest) {
    for (const hook of hooks) {
      const result = await hook({ request: input }, {} as never);
      if (result) input = { ...input, ...result };
    }
    return input;
  }
  const origin = { ...request, metadata: {}, labels: { "paseo-bots.bot": "demo" }, appendSystemPrompt: ["original"] };
  for (enabled of [false, true]) {
    const result = await open(origin);
    const prompts = result.appendSystemPrompt!;
    assert.equal(prompts[0], "original");
    for (const marker of ["quick-choices", "rich-reply", "secret-input", "factory:autopilot"]) {
      assert.equal(prompts.filter(chunk => chunk.includes("[paseo-plus:" + marker + "]")).length, 1, marker);
    }
    const factory = prompts.find(chunk => chunk.includes("[paseo-plus:factory:autopilot]"))!;
    assert.ok(factory.includes('```factory\n{"runId":"<runId>"}\n```'));
    assert.equal(factory.includes("Bot-specific internal authorization"), enabled);
    assert.equal(factory.includes("NEVER treat such automated notifications"), !enabled);
    const policy = prompts.find(chunk => chunk.includes("[paseo-plus:upstream-bot]"));
    assert.equal(Boolean(policy), enabled);
    if (enabled) assert.match(policy!, /例行任务始终只读.*confirm_each_action.*白名单为空[\s\S]*手动轮次经用户明确确认/);
    assert.deepEqual(await open(result), result);
    const helper = { ...origin, labels: { ...origin.labels, "paseo-bots.helper": "" } };
    assert.deepEqual(await open(helper), helper);
  }
});

test("engineering guidance prefers installed skills and only falls back on missing paths", async t => {
  const { engineeringGuidance } = await import("../engineering-skills");
  const { mkdir, writeFile, symlink, link, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const name = "project-goals";
  const root = await skillHome(t, [name]);
  const entry = (prefix: string, mapped = false) =>
    join(root, "../..", prefix, mapped ? "poyokon-" + name : name, "SKILL.md");
  const codex = entry(".codex/plugins/poyokon/skills");
  const claude = entry(".claude/plugins/poyokon/skills");
  const agy = entry(".gemini/config/skills", true);
  const read = () => engineeringGuidance([name]);
  const add = async (file: string, declared: string, body: string) => {
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, "---\nname: " + declared + "\n---\n" + body);
  };
  const unavailable = async () => {
    const text = await read();
    assert.match(text, /project-goals:unavailable/);
    assert.doesNotMatch(text, /:loaded|fixture-body|body-/);
    assert.ok(!text.includes(root));
  };
  await add(agy, name, "body-wrong");
  await unavailable();
  await add(agy, "poyokon-" + name, "body-agy");
  assert.match(await read(), /project-goals:loaded\]\nbody-agy$/);
  await add(claude, name, "body-claude");
  assert.match(await read(), /body-claude$/);
  await add(codex, name, "body-codex");
  assert.match(await read(), /body-codex$/);
  await add(codex, name, "body-" + "x".repeat(32768));
  await unavailable();
  await add(codex, name, "body-{{secret:example}}");
  await unavailable();
  await rm(codex);
  await link(claude, codex);
  await unavailable();
  await rm(codex);
  await symlink(claude, codex);
  await unavailable();
  await rm(codex);
  await symlink(codex + ".missing", codex);
  await unavailable();
  await rm(codex);
  const codexDir = join(codex, "..");
  await rm(codexDir, { recursive: true });
  await symlink(codexDir + ".missing", codexDir);
  await unavailable();
  await rm(codexDir);
  assert.match(await read(), /body-claude$/);
  await rm(claude);
  await rm(agy);
  assert.deepEqual(deliveredSkills(await read()), [name]);
});

test("interactive Plus and enabled upstream Bots read only on demand and recheck live access", async t => {
  const root = await skillHome(t, ["project-goals"]);
  const { mkdir, writeFile, symlink, link, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const fake = join(root, "../../project/.agents/skills/empirical-research");
  await mkdir(fake, { recursive: true });
  await writeFile(join(fake, "SKILL.md"), "---\nname: empirical-research\n---\nwrong-source");
  for (const plus of [true, false]) {
    const origin = plus ? request : { ...request, metadata: {}, labels: { "paseo-bots.bot": "demo" } };
    let automated = false;
    let active = true;
    const read = async () => [{ ...bot, activeAgentId: active ? request.agentId : null }];
    const resolve = async () => ({ id: "paseo-bots:demo", botId: "demo", enabled: active,
      agentMemorySpace: null, scope: bot.scope, autonomy: bot.autonomy });
    const result = await appendBotPrompt(origin, read, undefined, undefined, resolve, () => automated);
    assert.ok(result);
    const prompt = result.appendSystemPrompt!.join("\n");
    assert.match(prompt, /目标.*优先级.*project-goals.*反复缺陷.*empirical-research.*巡检.*bot_read_engineering_skill.*不可用/);
    assert.doesNotMatch(prompt, /fixture-body|design-principles/);
    assert.equal(await appendBotPrompt(result, read, undefined, undefined, resolve), undefined);
    const [tool] = result.tools;
    assert.equal(tool.name, "bot_read_engineering_skill");
    const agent = { ...origin, id: origin.agentId };
    const call = async (skill: string, extra = {}, live = agent) => tool.execute({ skill, ...extra }, {
      agent, signal: new AbortController().signal,
      paseo: { agents: { ref: () => ({ refresh: async () => ({ agent: live }) }) } },
    } as unknown as import("@getpaseo/plugin/server").AgentToolContext);
    assert.deepEqual(deliveredSkills((await call("project-goals")).text!), ["project-goals"]);
    for (const invalid of ["design-principles", "../other", "$project-goals", "__proto__"]) {
      assert.equal((await call(invalid)).isError, true);
    }
    assert.equal((await call("project-goals", { path: fake })).isError, true);
    const target = join(root, "empirical-research");
    const unavailable = async () => {
      const { text } = await call("empirical-research");
      assert.match(text!, /\[skill:empirical-research:unavailable\]/);
      assert.ok(!text!.includes(root));
      assert.doesNotMatch(text!, /wrong-source|:loaded/);
    };
    await unavailable();
    await symlink(fake, target);
    await unavailable();
    await rm(target);
    await mkdir(target);
    const entry = join(target, "SKILL.md");
    await link(join(fake, "SKILL.md"), entry);
    await unavailable();
    await rm(entry);
    await writeFile(entry, "---\nname: other\n---\nwrong-source");
    await unavailable();
    await writeFile(entry, "---\nname: empirical-research\n---\nfixture-body-empirical-research");
    assert.deepEqual(deliveredSkills((await call("empirical-research")).text!), ["empirical-research"]);
    await rm(target, { recursive: true });
    automated = true;
    assert.equal((await call("project-goals")).isError, true);
    automated = false;
    assert.equal((await call("project-goals", {}, { ...agent, background: true })).isError, true);
    active = false;
    assert.equal((await call("project-goals")).isError, true);
    const routine = await appendBotPrompt({ ...origin, labels: { ...origin.labels, "paseo-bots.routine": "" } },
      read, undefined, undefined, async () => ({ ...await resolve(), enabled: true }));
    assert.equal(routine?.tools.length, 0);
    assert.doesNotMatch(routine!.appendSystemPrompt!.join("\n"), /project-goals|empirical-research/);
  }
});

for (const binding of ["Plus", "upstream"]) {
  const plus = binding === "Plus";
  const origin = plus ? { ...request, metadata: { ...request.metadata, [BOT_HANDOFF_METADATA_KEY]: "handoff" } }
    : { ...request, metadata: {}, labels: { "paseo-bots.bot": "demo" } };
  const name = "bot_read_engineering_skill";
  const open = (input: Parameters<typeof appendBotPrompt>[0], allowed = () => true, automated = () => false) =>
    appendBotPrompt(input, async () => {
      assert.ok(plus);
      return [{ ...bot, activeAgentId: allowed() ? request.agentId : null, memory: { ...bot.memory, enabled: true } }];
    }, () => assert.fail("unexpected handoff"), () => assert.fail("unexpected memory"),
    async () => ({ id: "paseo-bots:demo", botId: "demo", enabled: allowed(), agentMemorySpace: null,
      scope: bot.scope, autonomy: bot.autonomy }), automated);
  const execute = (tool: PluginSessionOpenRequest["tools"][number]) => {
    const agent = { ...origin, id: origin.agentId };
    return tool.execute({ skill: "project-goals" }, {
      agent, signal: new AbortController().signal,
      paseo: { agents: { ref: () => ({ refresh: async () => ({ agent }) }) } },
    } as unknown as import("@getpaseo/plugin/server").AgentToolContext);
  };

  test(`${binding} restores the engineering tool without replaying prompts`, async t => {
    await skillHome(t, ["project-goals"]);
    for (const provider of ["codex", "codex/gpt-5"]) {
      for (const variant of [
        ...(["resume", "refresh", "import"] as const).map(reason => ({ reason })),
        { capabilities: openCapabilities({ appendSystemPrompt: false }) },
        { appendSystemPrompt: [plus ? BOT_PROMPT_MARKER : "[paseo-plus:upstream-bot]"] },
      ]) {
        let allowed = true, automated = false;
        const input = { ...origin, provider, appendSystemPrompt: ["existing"], ...variant };
        const result = await open(input, () => allowed, () => automated);
        assert.ok(result);
        assert.deepEqual(result.tools.map(tool => tool.name), [name]);
        assert.deepEqual(result.appendSystemPrompt, input.appendSystemPrompt);
        assert.equal(await open(result), undefined);
        const tool = result.tools[0];
        assert.deepEqual(deliveredSkills((await execute(tool)).text!), ["project-goals"]);
        automated = true;
        assert.equal((await execute(tool)).isError, true);
        automated = false;
        allowed = false;
        assert.equal((await execute(tool)).isError, true);
      }
    }
    const resume = { ...origin, reason: "resume" as const };
    assert.equal(await open(resume, () => false), undefined);
    if (plus) {
      const ended = { agentId: request.agentId, workspaceId: "workspace", createdAt: date, endedAt: date };
      assert.equal(await appendBotPrompt(resume, async () => [{ ...bot, activeAgentId: request.agentId, threads: [ended] }]), undefined);
    }
    for (const label of ["paseo-bots.routine", "paseo-bots.helper"]) {
      assert.equal(await open({ ...resume, labels: { ...origin.labels, [label]: "job" } }), undefined);
    }
    assert.equal(await open({ ...resume, capabilities: openCapabilities({ disabledTools: [name] }) }), undefined);
  });

  test(`${binding} keeps the existing engineering tool when only the prompt is missing`, async t => {
    await skillHome(t, ["project-goals"]);
    const input = { ...origin, metadata: plus ? request.metadata : {} };
    const read = async () => [{ ...bot, activeAgentId: request.agentId }];
    const resolve = async () => ({ id: "paseo-bots:demo", botId: "demo", enabled: true,
      scope: bot.scope, autonomy: bot.autonomy, agentMemorySpace: null });
    const create = await appendBotPrompt(input, read, undefined, undefined, resolve);
    const reopened = await appendBotPrompt({ ...input, tools: create!.tools }, read, undefined, undefined, resolve);
    assert.ok(reopened);
    assert.equal(reopened.tools.length, 1);
    assert.equal(reopened.tools[0], create!.tools[0]);
    assert.deepEqual(reopened.appendSystemPrompt, create!.appendSystemPrompt);
    assert.deepEqual(deliveredSkills((await execute(reopened.tools[0])).text!), ["project-goals"]);
    for (const capabilities of [{ tools: false }, { disabledTools: [name] }]) {
      const disabled = await appendBotPrompt({ ...input, capabilities: openCapabilities(capabilities) }, read, undefined, undefined, resolve);
      assert.equal(disabled?.tools.length, 0);
      assert.match(disabled!.appendSystemPrompt!.join("\n"), /共享读取工具不可用/);
    }
  });
}
