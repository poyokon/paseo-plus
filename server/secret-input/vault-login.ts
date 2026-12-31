import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout, clearTimeout } from "node:timers";
import type { z } from "zod";
import type { loginForm, LoginResult } from "../../shared/vaultwarden";

type Form = z.infer<typeof loginForm>;
export const bwPath = existsSync("/opt/homebrew/bin/bw") ? "/opt/homebrew/bin/bw" : "/usr/local/bin/bw";
const root = join(homedir(), ".paseo-plus/vaultwarden");
export function localEnv(profile = "") {
  return {
    PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", HOME: homedir(),
    ...(profile ? { BITWARDENCLI_APPDATA_DIR: join(root, profile) } : {}),
  };
}

type Action = "open" | "state" | "enroll" | "change" | "logout";
export function helper(action: Action, fields: Record<string, string> = {}) {
  return new Promise<{ output: string; error?: "invalid" | "limited" | "exists" | "unavailable" }>(resolve => {
    const child = execFile(join(homedir(), ".local/bin/paseo-vault"), [action], {
      env: localEnv(), cwd: homedir(), timeout: 25000, maxBuffer: 4096,
    }, (error, stdout) => {
      if (!error) resolve({ output: stdout.trim() });
      else resolve({ output: "", error: error.code === 2 ? "invalid" : error.code === 3 ? "limited" :
        error.code === 4 ? "exists" : "unavailable" });
    });
    child.stdin?.on("error", () => resolve({ output: "", error: "unavailable" }));
    child.stdin?.end(JSON.stringify(fields));
  });
}

export async function state() {
  const { output } = await helper("state");
  return output === "ready" || output === "empty" ? output : "unavailable" as const;
}

async function configure(profile: string, server: string) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  await mkdir(join(root, profile), { mode: 0o700 });
  return new Promise<boolean>(resolve => {
    execFile(bwPath, ["config", "server", server, "--nointeraction"],
      { cwd: homedir(), env: localEnv(profile), timeout: 12000 }, error => resolve(!error));
  });
}

export function loginFlow(binary = bwPath, prepare = configure, native = helper, inspect = state) {
  let busy = false;
  let disposed = false;
  let next = 0;
  let attempt: { challenge: string; answer: (code: string) => Promise<LoginResult>; stop: () => void } | undefined;

  async function begin(form: Form): Promise<LoginResult> {
    if (busy || disposed || Date.now() < next) return { status: "busy" };
    busy = true;
    next = Date.now() + 2000;
    const profile = randomBytes(16).toString("hex");
    const cleanup = async () => {
      try { await rm(join(root, profile), { recursive: true, force: true }); }
      finally { busy = false; }
    };
    try {
      const configured = await inspect();
      if (configured !== "empty") {
        busy = false;
        return { status: configured === "ready" ? "exists" : "failed" };
      }
      if (!await prepare(profile, form.server) || disposed) {
        await cleanup();
        return { status: "failed" };
      }
      const child = spawn(binary, ["login", "--raw", "--method", form.method], {
        env: localEnv(profile), cwd: homedir(), stdio: "pipe",
      });
      child.stdout.resume();
      let finish!: (result: LoginResult) => void;
      const first = new Promise<LoginResult>(resolve => { finish = resolve; });
      let stage: "email" | "password" | "check" | "waiting" = "email";
      let buffer = "";
      let ended = false;
      const requested = new Set<string>();
      let timeout: ReturnType<typeof setTimeout>;
      const stop = () => {
        if (ended) return;
        ended = true;
        clearTimeout(timeout);
        attempt = undefined;
        child.kill();
        finish({ status: "failed" });
      };
      function arm(ms: number) {
        clearTimeout(timeout);
        timeout = setTimeout(stop, ms);
      }
      arm(25000);
      attempt = { challenge: "", stop, answer: async () => ({ status: "expired" }) };
      child.on("error", stop);
      child.stdin.on("error", stop);
      child.stderr.on("data", (chunk: Buffer) => {
        if (ended || stage === "waiting") return;
        buffer = (buffer + chunk.toString()).slice(-1024);
        if (stage === "email" && buffer.includes("Email address:")) {
          stage = "password";
          buffer = "";
          child.stdin.write(form.email + "\n");
        } else if (stage === "password" && buffer.includes("Master password:")) {
          stage = "check";
          buffer = "";
          child.stdin.write(form.master + "\n");
        } else if (stage === "check" && /Two-step login code:|Enter OTP sent to login email:/.test(buffer)) {
          const status = buffer.includes("Enter OTP") ? "device" : "otp";
          if (requested.has(status)) {
            buffer = "";
            return;
          }
          requested.add(status);
          stage = "waiting";
          const challenge = randomBytes(32).toString("hex");
          arm(120000);
          attempt = { challenge, stop, answer: code => new Promise(resolve => {
            finish = resolve;
            stage = "check";
            buffer = "";
            attempt = { challenge: "", stop, answer: async () => ({ status: "expired" }) };
            arm(25000);
            child.stdin.write(code + "\n");
          }) };
          finish({ status, challenge });
        }
      });
      child.on("close", async code => {
        clearTimeout(timeout);
        attempt = undefined;
        const ok = !ended && !disposed && code === 0 && stage === "check";
        ended = true;
        if (ok) {
          const result = await native("enroll", { profile, email: form.email, server: form.server, master: form.master, pin: form.pin });
          if (!result.error && result.output === "Vaultwarden PIN configured.") {
            busy = false;
            finish({ status: "ready" });
            return;
          }
        }
        await cleanup().catch(() => {});
        finish({ status: "failed" });
      });
      return first;
    } catch {
      await cleanup().catch(() => {});
      return { status: "failed" };
    }
  }
  return {
    begin,
    async verify(challenge: string, code: string): Promise<LoginResult> {
      if (!challenge || challenge !== attempt?.challenge) return { status: "expired" };
      return attempt.answer(code);
    },
    cancel(challenge: string) {
      if (!challenge || challenge !== attempt?.challenge) return false;
      attempt.stop();
      return true;
    },
    dispose() { disposed = true; attempt?.stop(); },
  };
}
