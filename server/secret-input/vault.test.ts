import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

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

const { redactSecrets, SecretVault } = await import("./vault");

test("vault enforces strict session isolation and never exposes plaintext in metadata", async () => {
  const vault = new SecretVault({ sweepIntervalMs: 0 });
  try {
    const { secret, promptSnippet } = vault.create({
      agentId: "agent-a",
      label: "GitHub Login",
      kind: "credentials",
      fields: [
        { name: "username", value: "alice@example.com" },
        { name: "password", value: "Sup3rS3cret!Pass" },
      ],
      ttlSeconds: 900,
      oneTime: false,
      allowPlaintextRead: false,
    });

    assert.ok(secret.id.startsWith("sec_"));
    assert.deepEqual(secret.fieldNames, ["username", "password"]);
    assert.equal(secret.fieldLengths.password, "Sup3rS3cret!Pass".length);
    assert.equal(JSON.stringify(secret).includes("Sup3rS3cret!Pass"), false);
    assert.equal(JSON.stringify(secret).includes("alice@example.com"), false);
    assert.equal(promptSnippet.includes("Sup3rS3cret!Pass"), false);
    assert.ok(promptSnippet.includes(`{{secret:${secret.id}.username}}`));
    assert.ok(promptSnippet.includes(`{{secret:${secret.id}.password}}`));

    assert.equal(vault.list("agent-a").secrets.length, 1);
    assert.equal(vault.list("agent-b").secrets.length, 0);

    assert.throws(
      () => vault.resolveBatch("agent-b", [`{{secret:${secret.id}.password}}`]),
      /not found or expired/,
    );
    assert.throws(
      () => vault.readPlaintextOnce("agent-b", secret.id),
      /not found or expired/,
    );
    assert.equal(await vault.revoke("agent-b", secret.id), false);
    assert.equal(vault.list("agent-a").secrets.length, 1);
  } finally {
    await vault.dispose();
  }
});

test("vault resolves placeholders atomically and respects one-time burn semantics", async () => {
  const vault = new SecretVault({ sweepIntervalMs: 0 });
  try {
    const multi = vault.create({
      agentId: "agent-1",
      label: "DB",
      kind: "credentials",
      fields: [
        { name: "username", value: "dbuser" },
        { name: "password", value: "dbpass-999" },
      ],
      ttlSeconds: 900,
      oneTime: true,
      allowPlaintextRead: false,
    });

    assert.throws(
      () =>
        vault.resolveBatch("agent-1", [
          `{{secret:${multi.secret.id}.username}}`,
          `{{secret:${multi.secret.id}.missing_field}}`,
        ]),
      /does not exist/,
    );
    assert.equal(vault.list("agent-1").secrets.length, 1);

    assert.throws(
      () => vault.resolveBatch("agent-1", [`{{secret:${multi.secret.id}}}`]),
      /multiple fields/,
    );
    assert.equal(vault.list("agent-1").secrets.length, 1);

    const resolved = vault.resolveBatch("agent-1", [
      `user={{secret:${multi.secret.id}.username}}`,
      `pass={{secret:${multi.secret.id}.password}}`,
    ]);
    assert.deepEqual(resolved.values, ["user=dbuser", "pass=dbpass-999"]);
    assert.deepEqual(resolved.touchedSecretIds, [multi.secret.id]);
    assert.equal(vault.list("agent-1").secrets.length, 0);

    assert.throws(
      () => vault.resolveBatch("agent-1", [`{{secret:${multi.secret.id}.password}}`]),
      /not found or expired/,
    );
  } finally {
    await vault.dispose();
  }
});

test("vault enforces default-blind plaintext policy and burns after one opt-in read", async () => {
  const vault = new SecretVault({ sweepIntervalMs: 0 });
  try {
    const blind = vault.create({
      agentId: "agent-1",
      label: "Blind Key",
      kind: "token",
      fields: [{ name: "value", value: "sk-blind-123456" }],
      ttlSeconds: 900,
      oneTime: false,
      allowPlaintextRead: false,
    });

    assert.throws(
      () => vault.readPlaintextOnce("agent-1", blind.secret.id),
      /Plaintext read is disabled/,
    );
    assert.equal(vault.list("agent-1").secrets.length, 1);

    const optIn = vault.create({
      agentId: "agent-1",
      label: "Bitwarden MCP Entry",
      kind: "credentials",
      fields: [
        { name: "username", value: "bob" },
        { name: "password", value: "OptInPass!42" },
      ],
      ttlSeconds: 900,
      oneTime: false,
      allowPlaintextRead: true,
    });

    assert.equal(optIn.secret.oneTime, true);
    const read = vault.readPlaintextOnce("agent-1", optIn.secret.id);
    assert.deepEqual(read.fields, { username: "bob", password: "OptInPass!42" });

    assert.throws(
      () => vault.readPlaintextOnce("agent-1", optIn.secret.id),
      /not found or expired/,
    );
  } finally {
    await vault.dispose();
  }
});

test("vault expires secrets and removes materialized 0600 temp files on sweep, revoke, and dispose", async () => {
  let currentMs = 1_700_000_000_000;
  const tempRoot = await mkdtemp(join(tmpdir(), "paseo-secret-vault-test-"));
  const vault = new SecretVault({
    now: () => currentMs,
    tempRootDir: join(tempRoot, "ephemeral"),
    sweepIntervalMs: 0,
  });

  try {
    const created = vault.create({
      agentId: "agent-1",
      label: "Short Lived",
      kind: "token",
      fields: [{ name: "value", value: "ephemeral-secret-token" }],
      ttlSeconds: 300,
      oneTime: false,
      allowPlaintextRead: false,
    });

    const materialized = await vault.materializeField("agent-1", created.secret.id, undefined, 60);
    const fileContent = await readFile(materialized.path, "utf8");
    assert.equal(fileContent, "ephemeral-secret-token");
    const fileStat = await stat(materialized.path);
    assert.equal(fileStat.mode & 0o777, 0o600);

    currentMs += 61_000;
    await vault.sweepExpired();
    await assert.rejects(() => access(materialized.path));
    assert.equal(vault.list("agent-1").secrets.length, 1);

    const materialized2 = await vault.materializeField("agent-1", created.secret.id, undefined, 120);
    assert.equal(await readFile(materialized2.path, "utf8"), "ephemeral-secret-token");

    currentMs += 240_000;
    await vault.sweepExpired();
    assert.equal(vault.list("agent-1").secrets.length, 0);
    await assert.rejects(() => access(materialized2.path));
  } finally {
    await vault.dispose();
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("redactSecrets scrubs raw, url-encoded, base64, and json-escaped secret values", () => {
  const secret = "P@ss/w0rd+\"quoted\"";
  const b64 = Buffer.from(secret, "utf8").toString("base64");
  const uri = encodeURIComponent(secret);
  const jsonBody = JSON.stringify(secret).slice(1, -1);

  const output = `raw=${secret} uri=${uri} b64=${b64} json="${jsonBody}" ok=true`;
  const redacted = redactSecrets(output, [secret]);
  assert.equal(redacted.text.includes(secret), false);
  assert.equal(redacted.text.includes(b64), false);
  assert.equal(redacted.text.includes(uri), false);
  assert.equal(redacted.text.includes(jsonBody), false);
  assert.equal(redacted.redactedCount, 4);
  assert.ok(redacted.text.endsWith("ok=true"));
});

test("a single-use field cannot be consumed twice while the file write is pending", async (t) => {
  const vault = new SecretVault({ sweepIntervalMs: 0 });
  t.after(() => vault.dispose());
  const { secret } = vault.create({
    agentId: "a", label: "temp", kind: "token", fields: [{ name: "value", value: "sample" }],
    ttlSeconds: 60, oneTime: true, allowPlaintextRead: true,
  });
  const first = vault.materializeField("a", secret.id);
  assert.throws(() => vault.readPlaintextOnce("a", secret.id), /already in use/);
  assert.throws(() => vault.resolveBatch("a", [`{{secret:${secret.id}}}`]), /already in use/);
  await assert.rejects(vault.materializeField("a", secret.id), /already in use|expired/);
  const item = await first;
  assert.equal(await readFile(item.path, "utf8"), "sample");
  assert.equal(vault.list("a").secrets.length, 0);
  assert.equal(await vault.revoke("b", secret.id), false);
  assert.equal(await vault.revoke("a", secret.id), true);
  await assert.rejects(access(item.path));
});

test("revocation and unload wait for in-flight writers to remove temporary files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "paseo-race-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { readdir } = await import("node:fs/promises");
  for (const action of ["revoke", "close", "unload"]) {
    const vault = new SecretVault({ tempRootDir: root, sweepIntervalMs: 0 });
    const { secret } = vault.create({
      agentId: "a", label: "temp", kind: "token", fields: [{ name: "value", value: "sample" }],
      ttlSeconds: 60, oneTime: true, allowPlaintextRead: false,
    });
    const writing = assert.rejects(vault.materializeField("a", secret.id), /revoked/);
    if (action === "revoke") await vault.revoke("a", secret.id);
    if (action === "close") await vault.revokeAll("a");
    if (action === "unload") await vault.dispose();
    await writing;
    assert.deepEqual(await readdir(root), []);
    await vault.dispose();
  }
});

test("short inputs, unpaired surrogates and encoded values are handled safely", () => {
  assert.equal(redactSecrets("a!b", ["!"]).text, "a[REDACTED]b");
  assert.equal(redactSecrets("RED", ["R", "E", "D"]).text, "[REDACTED]");
  assert.equal(redactSecrets("abcde", ["abc", "cde"]).text, "[REDACTED]");
  assert.doesNotThrow(() => redactSecrets("normal", ["\ud800"]));
});

test("sealed fields reject changes and revoking a secret clears the per-entry key", async (t) => {
  const vault = new SecretVault({ sweepIntervalMs: 0 });
  t.after(() => vault.dispose());
  const { secret } = vault.create({
    agentId: "a", label: "demo", kind: "token", fields: [{ name: "value", value: "demo-plaintext" }],
    ttlSeconds: 60, oneTime: false, allowPlaintextRead: false,
  });
  const record = vault["secrets"].get(secret.id)!;
  const field = record.fields.get("value")!;
  assert.ok(!field.ciphertext.includes("demo-plaintext"));
  const ref = `{{secret:${secret.id}}}`;
  assert.equal(vault.resolveBatch("a", [ref]).values[0], "demo-plaintext");
  field.tag[0] ^= 1;
  assert.throws(() => vault.resolveBatch("a", [ref]));
  await vault.revoke("a", secret.id);
  assert.ok(record.key.every((byte) => byte === 0));
  assert.equal(record.fields.size, 0);
});
