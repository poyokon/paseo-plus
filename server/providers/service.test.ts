import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { findSvgIconProblem } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => loader.deregister());
const { registration, registerProviders } = await import("./service");
const { changeProvider, deepSeek, providerGlyphs, providerSchema, readProviders } = await import("../../shared/providers");

test("local ACP stays authoritative; CRUD is private, reloadable and revision checked", async t => {
  const root = await mkdtemp(join(tmpdir(), "plus-provider-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "providers.json");
  const config = join(root, "config.json");
  const original = JSON.stringify({ agents: { providers: { dsh: { extends: "acp", env: { KEY: "host-value" } } } } });
  await writeFile(config, original);
  const handlers = new Map<unknown, Function>();
  const registered: string[] = [];
  const reload = () => {
    registered.length = 0;
    registerProviders({
      handle(name: unknown, fn: Function) { handlers.set(name, fn); },
      registerProvider(entry: { id: string }) { registered.push(entry.id); },
    } as unknown as PluginServerContext, path, config);
  };
  reload();
  const read = () => handlers.get(readProviders)!();
  const change = (input: object) => handlers.get(changeProvider)!({ revision: read().revision, ...input });
  assert.deepEqual(registered, ["dsh"]);
  assert.equal(read().entries[0].local, true);
  const provider = { ...deepSeek, id: "test-cli", icon: "custom", glyph: "M2 2L5 7Z", command: ["example", "--acp"], models: [] };
  const result = await change({ action: "save", provider, key: "test-secret" });
  assert.equal(result.pending, true);
  assert.equal(result.entries[1].hasKey, true);
  assert.doesNotMatch(JSON.stringify(result), /test-secret|host-value/);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  await assert.rejects(change({ action: "save", provider, revision: "initial" }));
  await assert.rejects(change({ action: "save", provider: { ...provider, command: ["different"] } }));
  await assert.rejects(change({ action: "remove", id: "dsh" }));
  reload();
  assert.equal(read().pending, false);
  assert.deepEqual(registered, ["dsh", "test-cli"]);
  assert.deepEqual(handlers.get(providerGlyphs)!(), [{ id: "test-cli", path: provider.glyph }]);
  await change({ action: "save", provider: { ...provider, enabled: false }, key: null });
  reload();
  assert.deepEqual(registered, ["dsh"]);
  assert.equal(read().entries[1].hasKey, false);
  await change({ action: "remove", id: "test-cli" });
  assert.equal(read().entries.length, 1);
  assert.equal(await readFile(config, "utf8"), original);
  await writeFile(path, "{");
  reload();
  assert.throws(read);
  assert.equal(await readFile(path, "utf8"), "{");
});

test("reserved IDs, invalid arguments and duplicate models fail early; bundled icons pass host validation", async () => {
  for (const item of [{ id: "codex" }, { id: "../test" }, { command: ["x", " "] },
    { models: [...deepSeek.models, deepSeek.models[0]] }, { icon: "../other.svg" }, { icon: "custom", glyph: 'M0 0");}body{display:none}' }]) {
    assert.equal(providerSchema.safeParse({ ...deepSeek, ...item }).success, false);
  }
  for (const icon of ["deepseek", "terminal", "spark"] as const) {
    const entry = registration({ provider: { ...deepSeek, icon } });
    assert.equal(findSvgIconProblem(await readFile(entry.icon!, "utf8")), null);
  }
});

test("SDK starts an ACP process, injects only its key and returns the preset catalog with native modes", async () => {
  const script = `
    const lines = require("node:readline").createInterface({input:process.stdin});
    lines.on("line", line => {
      const {id,method} = JSON.parse(line);
      if (process.env.DEEPSEEK_API_KEY !== "fake-key") process.exit(1);
      const result = method === "initialize" ? {protocolVersion:1,agentCapabilities:{}} :
        {sessionId:"mock",modes:{currentModeId:"test",availableModes:[{id:"test",name:"Test"}]}};
      console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
    });
  `.replaceAll("\n", " ");
  const entry = registration({ provider: { ...deepSeek, command: [basename(process.execPath), "-e", script] }, key: "fake-key" });
  const launch = { command: process.execPath, args: ["-e", script], env: { PATH: dirname(process.execPath) } };
  const request = { versions: [1], capabilities: [], launch };
  assert.throws(() => entry.connect({ ...request, launch: { ...launch, args: [] } }));
  const connection = await entry.connect(request);
  try {
    const result = new Promise<void>((resolve, reject) => {
      connection.onEvent(event => {
        try {
          if (event.type !== "catalog") throw new Error(event.type);
          assert.deepEqual(event.catalog.models, deepSeek.models);
          assert.equal(event.catalog.defaultModel, deepSeek.models[0].id);
          assert.equal(event.catalog.modes[0].id, "test");
          resolve();
        } catch (e) { reject(e); }
      });
    });
    await connection.send({ type: "catalog", requestId: "catalog-test" });
    await result;
    assert.equal("DEEPSEEK_API_KEY" in launch.env, false);
  } finally { await connection.close(); }
});
