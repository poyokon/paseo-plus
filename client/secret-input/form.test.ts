import assert from "node:assert/strict";
import { registerHooks } from "node:module";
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

const [
  { formatSecretPromptReference, formatSecretRemainingTtl },
  { buildSecretCreatePayload, createInitialDraft, formatInsertSnippet },
] = await Promise.all([import("../../shared/secret-input"), import("./form")]);

test("buildSecretCreatePayload validates credentials, infers label, and forces oneTime when allowPlaintextRead is enabled", () => {
  const empty = createInitialDraft("credentials");
  const missingResult = buildSecretCreatePayload("agent-1", empty);
  assert.equal(missingResult.ok, false);

  const filled = {
    ...empty,
    username: "alice@example.com",
    password: "s3cret-value",
    url: "https://vault.example.com/login",
    allowPlaintextRead: true,
    oneTime: false,
  };
  const built = buildSecretCreatePayload("agent-1", filled);
  assert.equal(built.ok, true);
  if (built.ok) {
    assert.equal(built.input.label, "账号密码");
    assert.equal(built.input.oneTime, true);
    assert.equal(built.input.allowPlaintextRead, true);
    assert.deepEqual(
      built.input.fields.map((field) => field.name),
      ["username", "password", "url"],
    );
  }
});

test("buildSecretCreatePayload validates token and custom fields modes", () => {
  const tokenDraft = {
    ...createInitialDraft("token"),
    label: "OpenAI Key",
    tokenValue: "sk-test-token",
  };
  const tokenBuilt = buildSecretCreatePayload("agent-1", tokenDraft);
  assert.equal(tokenBuilt.ok, true);
  if (tokenBuilt.ok) {
    assert.deepEqual(tokenBuilt.input.fields, [{ name: "value", value: "sk-test-token" }]);
  }

  const duplicateFields = {
    ...createInitialDraft("fields"),
    customFields: [
      { key: "1", name: "TOKEN", value: "aaa", revealed: false },
      { key: "2", name: "TOKEN", value: "bbb", revealed: false },
    ],
  };
  const dupResult = buildSecretCreatePayload("agent-1", duplicateFields);
  assert.equal(dupResult.ok, false);

  const validFields = {
    ...createInitialDraft("fields"),
    customFields: [
      { key: "1", name: "CLIENT_ID", value: "id-1", revealed: false },
      { key: "2", name: "CLIENT_SECRET", value: "sec-2", revealed: false },
    ],
  };
  const fieldsBuilt = buildSecretCreatePayload("agent-1", validFields);
  assert.equal(fieldsBuilt.ok, true);
  if (fieldsBuilt.ok) {
    assert.equal(fieldsBuilt.input.label, "CLIENT_ID");
  }
});

test("prompt placeholder and TTL formatters produce safe references", () => {
  const tokenRef = formatSecretPromptReference({
    id: "sec_abc",
    label: "API Token",
    fieldNames: ["value"],
  });
  assert.equal(tokenRef, "[加密凭据: API Token | {{secret:sec_abc}}]");

  const credRef = formatSecretPromptReference({
    id: "sec_xyz",
    label: "GitHub",
    fieldNames: ["username", "password"],
  });
  assert.equal(
    credRef,
    "[加密凭据: GitHub | username={{secret:sec_xyz.username}} password={{secret:sec_xyz.password}}]",
  );

  assert.equal(formatInsertSnippet("", tokenRef), tokenRef);
  assert.equal(formatInsertSnippet("Save this ", tokenRef), tokenRef);
  assert.equal(formatInsertSnippet("Save this", tokenRef), ` ${tokenRef}`);

  const now = 1_700_000_000_000;
  assert.equal(formatSecretRemainingTtl(null, now), "会话内有效");
  assert.equal(formatSecretRemainingTtl(new Date(now - 1000).toISOString(), now), "已过期");
  assert.equal(formatSecretRemainingTtl(new Date(now + 15 * 60_000).toISOString(), now), "剩余 15 分钟");
  assert.equal(formatSecretRemainingTtl(new Date(now + 90 * 60_000).toISOString(), now), "剩余 1 小时 30 分钟");
});

test("credential labels never reuse a login, a URL with credentials, or its query string", () => {
  const result = buildSecretCreatePayload("a", {
    ...createInitialDraft(), username: "private-user", url: "https://example.test/?private=demo",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const snippet = formatSecretPromptReference({
    id: "sec_demo", label: result.input.label, fieldNames: result.input.fields.map((field) => field.name),
  });
  assert.doesNotMatch(snippet, /private|example\.test/);
  assert.equal(buildSecretCreatePayload("a", { ...createInitialDraft(), url: "https://example.test" }).ok, false);
});
