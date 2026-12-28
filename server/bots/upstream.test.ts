import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => loader.deregister());
const { UpstreamBots } = await import("./upstream");
const { isExcludedBotSession, upstreamBotId, isUpstreamRoutine } = await import("../../shared/bots");
const { isExcludedInteractiveSession } = await import("../session-open-guard");

const identity = { id: "bot-demo", name: "Demo", provider: "codex", cwd: null, chatWorkspace: "background" };
const binding = {
  botId: identity.id, enabled: true, agentMemorySpace: "demo",
  scope: { mode: "selected_projects" as const, projectIds: ["project"] },
  autonomy: { mode: "custom" as const, allowedActions: ["factory_launch_preview" as const] },
};

async function fixture(t: import("node:test").TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "upstream-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, "bots.json");
  const file = join(dir, "bindings.json");
  const create = () => new UpstreamBots(source, file);
  const populate = () => writeFile(source, JSON.stringify({ version: 3, values: {
    bots: [{ ...identity, private: "removed" }, { ...identity, id: "second" }], history: ["removed"],
  } }));
  return { source, file, create, populate, adapter: create() };
}

test("upstream discovery projects only public fields, refreshes cache and never writes settings", async t => {
  const { adapter, source, file, create, populate } = await fixture(t);
  assert.deepEqual(await adapter.discover(), []);
  await populate();
  const original = await readFile(source, "utf8");
  const list = await adapter.discover();
  assert.deepEqual(list[0], identity);
  list[0].name = "modified";
  assert.deepEqual((await adapter.discover())[0], identity);
  await Promise.all([adapter.update(identity.id, binding), adapter.update("second", { ...binding, botId: "second" })]);
  assert.equal((await create().readBindings()).length, 2);
  await adapter.update("second");
  assert.deepEqual(await create().readBindings(), [binding]);
  assert.equal(await readFile(source, "utf8"), original);
  assert.doesNotMatch(await readFile(file, "utf8"), /removed/);
  await writeFile(source, "{invalid");
  assert.deepEqual(await adapter.discover(), []);
  await populate();
  assert.equal((await adapter.discover()).length, 2);
});

test("upstream helper is excluded even with an empty label", () => {
  const session = { labels: { "paseo-bots.bot": identity.id, "paseo-bots.routine": "", "paseo-bots.helper": "" } };
  assert.equal(upstreamBotId(session), identity.id);
  assert.equal(isUpstreamRoutine(session), true);
  assert.equal(isExcludedBotSession(session), true);
  assert.equal(isExcludedInteractiveSession(session as never), true);
});
