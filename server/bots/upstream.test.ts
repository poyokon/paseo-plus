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

test("upstream avatar is projected by digest, bounded and invalidated without exposing image bytes in lists", async t => {
  const { adapter, source } = await fixture(t);
  const image = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
  const set = (imageUrl: string) => writeFile(source, JSON.stringify({ bots: [{ ...identity,
    avatar: { imageUrl, seed: "secret", style: "blob", palette: 3, shape: "rounded", imageId: "injected" } }] }));
  await set(image);
  const list = await adapter.discover();
  const id = list[0].avatar?.imageId;
  assert.ok(id);
  assert.deepEqual(list[0].avatar, { imageId: id, style: "blob", palette: 3, shape: "rounded" });
  assert.doesNotMatch(JSON.stringify(list), /secret|base64|injected/);
  assert.equal(await adapter.avatar(identity.id, id), image);
  assert.equal(await adapter.avatar("other", id), null);
  for (const invalid of ["file:///private", "https://example.com", "data:image/svg+xml;base64,AAAA",
    "data:image/png;base64,AAAA", image + "!", image.slice(0, -2) + "A".repeat(700000)]) {
    await set(invalid);
    assert.equal(await adapter.avatar(identity.id, id), null);
    assert.equal((await adapter.discover())[0].avatar?.imageId, undefined);
  }
});

test("scheduled runtime requires enabled binding, stays private and rejects archived, malformed or symlink sources", async t => {
  const { adapter, source, file } = await fixture(t);
  const id = "paseo-bots:" + identity.id;
  const runtime = { model: "m", modeId: "ask", thinkingOptionId: "high", options: { fast_mode: true }, soul: "persona" };
  const save = (patch = {}) => writeFile(source, JSON.stringify({ values: { bots: [
    { ...identity, ...runtime, routines: [{ webhook: "excluded" }], credentials: "excluded", ...patch },
  ] } }));
  await save();
  assert.equal(await adapter.scheduledBot(id), undefined);
  await adapter.update(identity.id, { ...binding, enabled: false });
  assert.equal(await adapter.scheduledBot(id), undefined);
  await adapter.update(identity.id, binding);
  assert.deepEqual(await adapter.discover(), [identity]);
  assert.deepEqual(await adapter.scheduledBot(id), { ...identity, ...runtime });
  for (const patch of [{ archived: true }, { enabled: false }, { modeId: 1 }, { options: [] }]) {
    await save(patch);
    assert.equal(await adapter.scheduledBot(id), undefined);
  }
  await save();
  const link = source + ".link";
  await (await import("node:fs/promises")).symlink(source, link);
  assert.equal(await new UpstreamBots(link, file).scheduledBot(id), undefined);
});
