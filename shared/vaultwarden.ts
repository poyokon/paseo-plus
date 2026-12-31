import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const auth = z.object({ session: z.string().regex(/^[0-9a-f]{64}$/) });
export const idleMs = 5 * 60_000;
export const vaultPin = z.string().regex(/^[0-9]{4,10}$/);
export const unlockVault = defineRpc({
  name: "vaultwarden.unlock", input: z.object({ pin: vaultPin }),
  output: z.union([auth, z.object({ error: z.enum(["invalid", "limited", "unavailable"]) })]),
});
export const touchVault = defineRpc({ name: "vaultwarden.touch", input: auth, output: z.boolean() });
export const lockVault = defineRpc({ name: "vaultwarden.lock", input: auth, output: z.boolean() });
const target = z.object({ organizationId: z.uuid(), collectionId: z.uuid() });
const snapshot = z.object({
  items: z.array(z.object({
    id: z.uuid(), name: z.string(), username: z.string(), site: z.string(), available: z.boolean(),
  })),
  collections: z.array(target.extend({ label: z.string(), verified: z.boolean() })),
});
export type VaultSnapshot = z.infer<typeof snapshot>;

export const browseVault = defineRpc({
  name: "vaultwarden.list", input: auth, output: snapshot,
});
export const revealLogin = defineRpc({
  name: "vaultwarden.reveal", input: auth.extend({ id: z.uuid() }), output: z.string().min(1),
});
export const addLogin = defineRpc({
  name: "vaultwarden.add",
  input: auth.extend({
    name: z.string().trim().min(1).max(200),
    username: z.string().trim().min(1).max(512),
    password: z.string().min(1).max(4096),
    site: z.union([z.literal(""), z.url({ protocol: /^https?$/ }).max(2048)]),
    target: target.nullable(),
  }),
  output: z.enum(["saved", "unavailable", "uncertain"]),
});

const challengeId = z.string().regex(/^[0-9a-f]{64}$/);
export const loginForm = z.object({
  server: z.string().trim().max(512).refine(value => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password &&
        !url.search && !url.hash && !url.pathname.includes("//");
    } catch { return false; }
  }).transform(value => new URL(value).href.replace(/\/$/, "")),
  email: z.email().max(254),
  master: z.string().min(1).max(1024).regex(/^[^\u0000-\u001f\u007f]+$/),
  method: z.enum(["0", "1"]),
  pin: vaultPin,
});
const loginResult = z.union([
  z.object({ status: z.enum(["ready", "failed", "exists", "busy", "expired"]) }),
  z.object({ status: z.enum(["otp", "device"]), challenge: challengeId }),
]);
export type LoginResult = z.infer<typeof loginResult>;
export const vaultState = defineRpc({
  name: "vaultwarden.state", input: z.object({}), output: z.enum(["empty", "ready", "unavailable"]),
});
export const loginVault = defineRpc({ name: "vaultwarden.login", input: loginForm, output: loginResult });
export const verifyVault = defineRpc({
  name: "vaultwarden.verify", input: z.object({ challenge: challengeId, code: z.string().regex(/^[0-9]{6,8}$/) }),
  output: loginResult,
});
export const cancelLogin = defineRpc({
  name: "vaultwarden.cancel", input: z.object({ challenge: challengeId }), output: z.boolean(),
});
export const manageVault = defineRpc({
  name: "vaultwarden.manage",
  input: z.discriminatedUnion("action", [
    auth.extend({ action: z.literal("change"), pin: vaultPin, next: vaultPin }),
    auth.extend({ action: z.literal("logout"), pin: vaultPin }),
  ]),
  output: z.enum(["ok", "invalid", "limited", "unavailable"]),
});

const requestKey = z.object({ agentId: z.string().min(1), requestId: z.uuid() });
export const answerCredential = defineRpc({
  name: "vaultwarden.answer",
  input: z.discriminatedUnion("action", [
    requestKey.extend({ action: z.literal("reject") }),
    requestKey.extend({ action: z.literal("save"), login: addLogin.input }),
    requestKey.extend({ action: z.literal("use"), session: auth.shape.session, itemId: z.uuid() }),
  ]),
  output: z.enum(["saved", "authorized", "rejected", "expired", "unavailable", "uncertain"]),
});
