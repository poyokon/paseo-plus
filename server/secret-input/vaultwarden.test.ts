import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

registerHooks({
  resolve(specifier, context, next) {
    return next((specifier.endsWith("/vaultwarden") || specifier.endsWith("/vault-login")) ? specifier + ".ts" : specifier, context);
  },
});
const { browse, reveal, createLogin, vaultSessions } = await import("./vaultwarden");
const { loginFlow } = await import("./vault-login");
const { addLogin, unlockVault, idleMs, loginForm, manageVault } = await import("../../shared/vaultwarden");

const target = { organizationId: randomUUID(), collectionId: randomUUID() };
const collection = { id: target.collectionId, organizationId: target.organizationId, name: "Team" };
const input = { name: "Example", username: "alice", password: " demo secret ", session: "a".repeat(64),
  site: "https://example.org/path", target };
const row = { id: randomUUID(), type: 1, name: input.name, reprompt: 0,
  login: { username: input.username, password: input.password,
    uris: [{ uri: "https://user:pass@example.org/path?token=abc" }] } };

function mock(options: { denied?: boolean; mismatch?: boolean; lost?: boolean; personal?: boolean } = {}) {
  const writes: unknown[] = [];
  async function run(args: string[], encoded?: string) {
    switch (args.slice(0, 2).join(" ")) {
      case "sync": return null;
      case "list items": return [row, { type: 5 }, { ...row, deletedDate: "yesterday" }];
      case "list organizations": return [{ id: target.organizationId, name: "Org" }];
      case "list collections": return [{ ...collection, readOnly: options.denied }];
      case "create item":
        writes.push(JSON.parse(Buffer.from(encoded!, "base64").toString()));
        if (options.lost) throw Error("network");
        return { id: row.id };
      case "get item":
        return { ...row, organizationId: options.personal ? null : target.organizationId,
          collectionIds: options.personal ? null : [options.mismatch ? randomUUID() : target.collectionId] };
      default: throw Error("unexpected call");
    }
  }
  return { run, writes };
}

test("list projects metadata only and marks unknown permissions", async () => {
  const result = await browse(mock().run);
  assert.deepEqual(result.items, [{ id: row.id, name: "Example", username: "alice", site: "example.org", available: true }]);
  assert.equal(result.collections[0].verified, false);
  assert.deepEqual((await browse(mock({ denied: true }).run)).collections, []);
});

test("reveal checks exact item and refuses hidden, deleted or reprompt logins", async () => {
  assert.equal(await reveal(mock().run, row.id), input.password);
  for (const override of [{ id: randomUUID() }, { reprompt: 1 }, { viewPassword: false },
    { deletedDate: "today" }, { login: { password: null } }]) {
    await assert.rejects(reveal(async () => ({ ...row, ...override }), row.id));
  }
});

for (const personal of [true, false]) {
  test("create and verify " + (personal ? "personal" : "organization") + " login", async () => {
    const { run, writes } = mock({ personal });
    assert.equal(await createLogin(run, { ...input, target: personal ? null : target }), "saved");
    assert.deepEqual(writes, [{ type: 1, name: input.name,
      organizationId: personal ? null : target.organizationId, collectionIds: personal ? [] : [target.collectionId],
      login: { username: input.username, password: input.password, uris: [{ uri: input.site, match: null }] } }]);
  });
}
test("refuse stale or cross-org destinations before write", async () => {
  for (const denied of [true, false]) {
    const { run, writes } = mock({ denied });
    assert.equal(await createLogin(run, denied ? input : { ...input, target: { ...target, organizationId: randomUUID() } }), "unavailable");
    assert.equal(writes.length, 0);
  }
});
test("no retry or personal fallback on lost response or target mismatch", async () => {
  for (const options of [{ lost: true }, { mismatch: true }, { personal: true }]) {
    const { run, writes } = mock(options);
    assert.equal(await createLogin(run, input), "uncertain");
    assert.equal(writes.length, 1);
  }
});
test("require explicit destination, preserve password whitespace and validate site", () => {
  assert.deepEqual(addLogin.input.parse(input), input);
  for (const field of [{ site: "javascript:alert(1)" }, { password: "" }, { name: " " }, { target: undefined }])
    assert.equal(addLogin.input.safeParse({ ...input, ...field }).success, false);
});

test("PIN unlock accepts 4 through 10 digits and preserves leading zeros", () => {
  for (const pin of ["", "123", "12a4", "12345678901", "１２３４", "00000a", " 000000", 123456])
    assert.equal(unlockVault.input.safeParse({ pin }).success, false);
  for (let length = 4; length <= 10; length++) {
    const pin = "0".repeat(length);
    assert.equal(unlockVault.input.parse({ pin }).pin, pin);
  }
});

test("after 5 minutes no stale token may renew, reveal, or return a pending result", async () => {
  let now = 100;
  const vault = vaultSessions(async () => ({ key: "private" }), () => now);
  const result = await vault.unlock("123456");
  assert.ok("session" in result);
  const session = result.session;
  assert.equal(session.length, 64);
  assert.equal(JSON.stringify(result).includes("private"), false);
  assert.equal(vault.touch("private"), false);
  now += 299999;
  assert.ok(vault.touch(session));
  now += 299999;
  assert.equal(await vault.use(session, async () => 1), 1);
  assert.equal(idleMs, 300000);
  await assert.rejects(vault.use(session, async () => { now += idleMs; return "sensitive"; }), /locked/);
  assert.equal(vault.touch(session), false);
  await assert.rejects(vault.use(session, async () => 1), /locked/);
});

test("manual lock, plugin cleanup and subsequent unlock revoke old access", async () => {
  let now = 1;
  const vault = vaultSessions(async () => ({ key: "private" }), () => now);
  const first = await vault.unlock("123456");
  assert.ok("session" in first);
  now += 3000;
  const second = await vault.unlock("123456");
  assert.ok("session" in second);
  assert.equal(vault.touch(first.session), false);
  assert.equal(vault.lock(first.session), false);
  assert.equal(vault.lock(second.session), true);
  assert.equal(vault.touch(second.session), false);
  now += 3000;
  const third = await vault.unlock("123456");
  assert.ok("session" in third);
  vault.clear();
  assert.equal(vault.touch(third.session), false);
});

test("reject simultaneous and rapid attempts before calling helper", async () => {
  let count = 0;
  let now = 0;
  const vault = vaultSessions(async () => { count++; return { error: "invalid" }; }, () => now);
  const first = vault.unlock("111111");
  assert.deepEqual(await vault.unlock("222222"), { error: "limited" });
  assert.deepEqual(await first, { error: "invalid" });
  now += 1999;
  assert.deepEqual(await vault.unlock("333333"), { error: "limited" });
  assert.equal(count, 1);
});

const setupForm = { server: "https://example.org", email: "demo@example.org", master: "dummy value", pin: "0123", method: "0" as const };
test("enrollment, rotation and logout use the same PIN rules", () => {
  const change = { action: "change", session: input.session, pin: "001234", next: "0001" };
  assert.equal(manageVault.input.safeParse(change).success, true);
  assert.equal(manageVault.input.safeParse({ ...change, pin: "0123" }).success, true);
  for (let length = 4; length <= 10; length++) {
    const pin = "0123456789".slice(0, length);
    assert.equal(loginForm.safeParse({ ...setupForm, pin }).success, true);
    assert.equal(manageVault.input.safeParse({ ...change, pin, next: pin }).success, true);
    assert.equal(manageVault.input.safeParse({ action: "logout", session: input.session, pin }).success, true);
  }
  for (const pin of ["123", "12345678901", "12 4", "abcd"]) {
    assert.equal(loginForm.safeParse({ ...setupForm, pin }).success, false);
    assert.equal(manageVault.input.safeParse({ ...change, next: pin }).success, false);
  }
});

test("validate enrollment and management inputs", () => {
  assert.deepEqual(loginForm.parse(setupForm), setupForm);
  for (const server of ["http://example.org", "https://user:pass@example.org", "https://example.org?token=x", "file:///test"])
    assert.equal(loginForm.safeParse({ ...setupForm, server }).success, false);
  for (const master of ["", "secret\nmore", "abc\u0000"])
    assert.equal(loginForm.safeParse({ ...setupForm, master }).success, false);
  assert.equal(manageVault.input.safeParse({ action: "logout", pin: "123456" }).success, false);
  assert.equal(manageVault.input.safeParse({ action: "change", pin: "123456", session: input.session }).success, false);
});

test("enrollment cannot overwrite an existing account", async () => {
  const flow = loginFlow(undefined, undefined, undefined, async () => "ready" as const);
  assert.deepEqual(await flow.begin(setupForm), { status: "exists" });
});

test("login handles two-step and device challenges once, keeps credentials off argv and requires successful verification", async t => {
  const dir = await mkdtemp(join(tmpdir(), "vault-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = join(dir, "bw");
  await writeFile(executable, `#!/usr/bin/env node
const assert = require("node:assert/strict");
assert.deepEqual(process.argv.slice(2), ["login","--raw","--method","0"]);
assert.match(process.env.BITWARDENCLI_APPDATA_DIR, /vaultwarden\\/[0-9a-f]{32}$/);
const lines = require("node:readline").createInterface({input:process.stdin});
const prompts = ["Email address:", "Master password:", "Two-step login code:", "Enter OTP sent to login email:"];
const answers = ["demo@example.org","dummy value","123456","654321"];
process.stderr.write(prompts[0]);
let i=0;
lines.on("line", text => {
  if (answers[i] !== text) process.exit(2);
  process.stderr.write(prompts[i++]);
  if(i===4) process.exit(0);
  process.stderr.write(prompts[i]);
});
`, { mode: 0o700 });
  let saves = 0;
  const create = () => loginFlow(executable, async () => true, async (op, values) => {
    assert.equal(op, "enroll");
    assert.equal(values?.master, setupForm.master);
    saves++;
    return { output: "Vaultwarden PIN configured." };
  }, async () => "empty" as const);
  const flow = create();
  t.after(() => flow.dispose());
  const a = await flow.begin(setupForm);
  assert.ok("challenge" in a && a.status === "otp");
  assert.equal(saves, 0);
  assert.equal((await flow.begin(setupForm)).status, "busy");
  assert.equal((await flow.verify("invalid", "123456")).status, "expired");
  const b = await flow.verify(a.challenge, "123456");
  assert.ok("challenge" in b && b.status === "device");
  assert.notEqual(b.challenge, a.challenge);
  assert.equal((await flow.verify(a.challenge, "123456")).status, "expired");
  assert.equal((await flow.verify(b.challenge, "654321")).status, "ready");
  assert.equal(saves, 1);
  for (const cancel of [true, false]) {
    const other = create();
    t.after(() => other.dispose());
    const result = await other.begin(setupForm);
    assert.ok("challenge" in result);
    if (cancel) assert.ok(other.cancel(result.challenge));
    else assert.equal((await other.verify(result.challenge, "654321")).status, "failed");
    assert.equal((await other.verify(result.challenge, "123456")).status, "expired");
    assert.equal(saves, 1);
  }
});
