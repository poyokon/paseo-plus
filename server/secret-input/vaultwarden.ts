import { setTimeout, clearTimeout } from "node:timers";
import { execFile } from "node:child_process";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { bwPath, helper, localEnv, loginFlow, state } from "./vault-login";
import { addLogin, browseVault, revealLogin, idleMs, vaultState, loginVault, verifyVault, cancelLogin, manageVault, unlockVault, touchVault, lockVault } from "../../shared/vaultwarden";

type Run = (args: string[], encoded?: string) => Promise<unknown>;

function cli(key: () => string, profile?: string): Run {
  return (args, encoded) => new Promise((resolve, reject) => {
    const fail = () => reject(new Error("Vaultwarden unavailable"));
    const child = execFile(bwPath, [...args, "--nointeraction"], {
      timeout: 25000, maxBuffer: 32 * 1024 * 1024,
      cwd: homedir(), env: { ...localEnv(profile), BW_SESSION: key() },
    }, (error, stdout) => {
      if (error) return fail();
      try { resolve(args[0] === "sync" ? null : JSON.parse(stdout)); }
      catch { fail(); }
    });
    child.stdin?.on("error", fail);
    child.stdin?.end(encoded ?? "");
  });
}

const item = z.object({
  id: z.uuid(), type: z.number(), name: z.string(), deletedDate: z.string().nullish(),
  reprompt: z.number().optional(), viewPassword: z.boolean().optional(),
  login: z.object({
    username: z.string().nullish(), password: z.string().nullish(),
    uris: z.array(z.object({ uri: z.string().nullish() })).nullish(),
  }).nullish(),
});
type Item = z.infer<typeof item>;
function available(i: Item) {
  return i.type === 1 && !i.deletedDate && i.reprompt === 0 && i.viewPassword !== false && !!i.login?.password;
}
function hostname(uri?: string | null) {
  if (!uri) return "";
  try { return new URL(uri).hostname; } catch { return ""; }
}

async function destinations(run: Run) {
  const orgs = z.array(z.object({ id: z.uuid(), name: z.string() })).parse(await run(["list", "organizations"]));
  const rows = z.array(z.object({
    id: z.uuid(), name: z.string(), organizationId: z.uuid(), readOnly: z.boolean().optional(),
  })).parse(await run(["list", "collections"]));
  return rows.flatMap(c => {
    const org = orgs.find(o => o.id === c.organizationId);
    if (!org || c.readOnly) return [];
    return [{ organizationId: org.id, collectionId: c.id, verified: c.readOnly === false,
      label: org.name + " / " + c.name + " · " + c.id.slice(0, 8) }];
  });
}

export async function browse(run: Run) {
  await run(["sync"]);
  const rows = z.array(z.object({ type: z.number() }).passthrough()).parse(await run(["list", "items"]));
  const items = rows.filter(i => i.type === 1).map(i => item.parse(i));
  return {
    items: items.filter(i => !i.deletedDate && i.login).map(i => ({
      id: i.id, name: i.name, username: i.login?.username ?? "",
      site: hostname(i.login?.uris?.[0]?.uri), available: available(i),
    })),
    collections: await destinations(run),
  };
}

export async function reveal(run: Run, id: string) {
  await run(["sync"]);
  const row = item.parse(await run(["get", "item", id]));
  if (row.id !== id || !available(row)) throw new Error("Unavailable");
  return row.login!.password!;
}

export async function createLogin(run: Run, input: z.infer<typeof addLogin.input>, verified?: (id: string) => void) {
  const { target, name, username, password, site } = input;
  await run(["sync"]);
  if (target && !(await destinations(run)).some(c =>
    c.organizationId === target.organizationId && c.collectionId === target.collectionId
  )) return "unavailable" as const;
  const payload = {
    type: 1, name, organizationId: target?.organizationId ?? null,
    collectionIds: target ? [target.collectionId] : [],
    login: { username, password, uris: site ? [{ uri: site, match: null }] : [] },
  };
  try {
    const encoded = Buffer.from(JSON.stringify(payload)).toString("base64");
    const { id } = z.object({ id: z.uuid() }).parse(await run(["create", "item"], encoded));
    await run(["sync"]);
    const saved = item.extend({
      organizationId: z.uuid().nullish(), collectionIds: z.array(z.uuid()).nullish(),
    }).parse(await run(["get", "item", id]));
    const ids = saved.collectionIds ?? [];
    if (saved.id === id && saved.type === 1 && !saved.deletedDate && saved.name === name &&
      saved.login?.username === username && (saved.organizationId ?? null) === payload.organizationId &&
      ids.length === payload.collectionIds.length && (!target || ids[0] === target.collectionId)) {
      verified?.(id);
      return "saved" as const;
    }
  } catch { return "uncertain" as const; }
  return "uncertain" as const;
}

async function safe<T>(work: () => Promise<T>) {
  try { return await work(); }
  catch { throw new Error("Vaultwarden unavailable"); }
}

type UnlockResult = { key: string; profile?: string } | { error: "invalid" | "limited" | "unavailable" };

async function keychain(pin: string): Promise<UnlockResult> {
  const { output, error } = await helper("open", { pin });
  if (error) return { error: error === "exists" ? "unavailable" : error };
  return z.object({
    key: z.string().regex(/^[a-zA-Z0-9+/]{40,128}={0,2}$/),
    profile: z.union([z.literal(""), z.string().regex(/^[0-9a-f]{32}$/)]),
  }).parse(JSON.parse(output));
}

export function vaultSessions(open = keychain, now = Date.now) {
  let current: { token: string; key: string; profile?: string; expires: number } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unlocking = false;
  let nextAttempt = 0;
  function clear() {
    clearTimeout(timer);
    current = undefined;
  }
  function renew() {
    if (!current) return;
    clearTimeout(timer);
    current.expires = now() + idleMs;
    timer = setTimeout(clear, idleMs);
  }
  function check(token: string) {
    if (current && now() >= current.expires) clear();
    if (!current || token !== current.token) throw new Error("Vault locked");
    return current.key;
  }
  return {
    async unlock(pin: string) {
      if (unlocking || now() < nextAttempt) return { error: "limited" as const };
      unlocking = true;
      nextAttempt = now() + 2000;
      try {
        const result = await open(pin);
        if ("error" in result) return result;
        const token = randomBytes(32).toString("hex");
        current = { token, key: result.key, profile: result.profile, expires: 0 };
        renew();
        return { session: token };
      } finally { unlocking = false; }
    },
    touch(token: string) {
      try { check(token); renew(); return true; }
      catch { return false; }
    },
    lock(token: string) {
      if (current?.token !== token) return false;
      clear();
      return true;
    },
    async use<T>(token: string, task: (run: Run) => Promise<T>) {
      check(token);
      renew();
      const result = await task(cli(() => check(token), current?.profile));
      check(token);
      return result;
    },
    clear,
  };
}

export function registerVaultwarden(server: PluginServerContext, vault = vaultSessions()) {
  const login = loginFlow();
  server.handle(vaultState, () => safe(state));
  server.handle(loginVault, form => safe(() => login.begin(form)));
  server.handle(verifyVault, ({ challenge, code }) => safe(() => login.verify(challenge, code)));
  server.handle(cancelLogin, ({ challenge }) => login.cancel(challenge));
  server.handle(manageVault, async input => {
    if (!vault.touch(input.session)) return "unavailable" as const;
    const result = await helper(input.action, input.action === "change" ?
      { pin: input.pin, next: input.next } : { pin: input.pin });
    if (result.error === "invalid" || result.error === "limited") {
      if (result.error === "limited") vault.clear();
      return result.error;
    }
    vault.clear();
    return result.output === "ok" ? "ok" as const : "unavailable" as const;
  });
  server.handle(unlockVault, ({ pin }) => safe(() => vault.unlock(pin)));
  server.handle(touchVault, ({ session }) => vault.touch(session));
  server.handle(lockVault, ({ session }) => vault.lock(session));
  server.handle(browseVault, ({ session }) => safe(() => vault.use(session, browse)));
  server.handle(revealLogin, ({ session, id }) => safe(() => vault.use(session, run => reveal(run, id))));
  server.handle(addLogin, input => safe(() => vault.use(input.session, run => createLogin(run, input))));
  return () => { login.dispose(); vault.clear(); };
}
