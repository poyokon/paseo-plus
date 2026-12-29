import { spawn, type ChildProcess } from "node:child_process";
import { stat } from "node:fs/promises";
import type { ScheduleRunOrigin } from "../../shared/schedules";

export const MAX_SCRIPT_OUTPUT_BYTES = 64 * 1024;
export const DEFAULT_KILL_GRACE_MS = 1_500;
const FINAL_SETTLE_BUFFER_MS = 300;

const ALLOWED_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
  "TERM",
  "SYSTEMROOT",
  "COMSPEC",
  "WINDIR",
]);

export interface ScriptRunnerInput {
  scheduleId: string;
  runId: string;
  origin: ScheduleRunOrigin;
  scheduledAt: string;
  command: string;
  args: readonly string[];
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  killGraceMs?: number;
}

export interface ScriptRunnerResult {
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  lastLineTruncated: boolean;
  stderrTruncated: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  spawnErrorCode: string | null;
  durationMs: number;
}

export type ScriptRunnerFn = (input: ScriptRunnerInput) => Promise<ScriptRunnerResult>;

function errnoCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const handle = timer as number | NodeJS.Timeout;
  if (typeof handle !== "number") handle.unref?.();
}

export function buildSanitizedScriptEnv(
  input: Pick<ScriptRunnerInput, "scheduleId" | "runId" | "origin" | "scheduledAt">,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (!ALLOWED_ENV_KEYS.has(key.toUpperCase())) continue;
    env[key] = value;
  }
  env.PASEO_SCHEDULE_ID = input.scheduleId;
  env.PASEO_SCHEDULE_RUN_ID = input.runId;
  env.PASEO_SCHEDULE_ORIGIN = input.origin;
  env.PASEO_SCHEDULE_SCHEDULED_AT = input.scheduledAt;
  return env;
}

class BoundedTailBuffer {
  private readonly maxBytes: number;
  private chunks: Buffer[] = [];
  private bufferedBytes = 0;
  private totalSeenBytes = 0;
  private truncated = false;
  private currentLineStartOffset = 0;
  private currentLineHasNonWs = false;
  private lastNonEmptyLineStartOffset = -1;

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;

    for (let i = 0; i < chunk.length; i += 1) {
      const byte = chunk[i]!;
      this.totalSeenBytes += 1;
      if (byte === 0x0a) {
        if (this.currentLineHasNonWs) {
          this.lastNonEmptyLineStartOffset = this.currentLineStartOffset;
        }
        this.currentLineStartOffset = this.totalSeenBytes;
        this.currentLineHasNonWs = false;
      } else if (byte !== 0x0d && byte !== 0x20 && byte !== 0x09) {
        this.currentLineHasNonWs = true;
      }
    }

    if (chunk.length >= this.maxBytes) {
      const tail = Buffer.from(chunk.subarray(chunk.length - this.maxBytes));
      this.chunks = [tail];
      this.bufferedBytes = tail.length;
      this.truncated = true;
      return;
    }

    this.chunks.push(Buffer.from(chunk));
    this.bufferedBytes += chunk.length;

    if (this.bufferedBytes > this.maxBytes) {
      this.truncated = true;
      let overflow = this.bufferedBytes - this.maxBytes;
      while (overflow > 0 && this.chunks.length > 0) {
        const head = this.chunks[0]!;
        if (head.length <= overflow) {
          this.chunks.shift();
          overflow -= head.length;
          this.bufferedBytes -= head.length;
        } else {
          this.chunks[0] = head.subarray(overflow);
          this.bufferedBytes -= overflow;
          overflow = 0;
        }
      }
    }
  }

  finish(): { text: string; truncated: boolean; lastLineTruncated: boolean } {
    const finalLineStart = this.currentLineHasNonWs
      ? this.currentLineStartOffset
      : this.lastNonEmptyLineStartOffset;
    const windowStart = this.totalSeenBytes - this.bufferedBytes;
    const lastLineTruncated = finalLineStart >= 0 && finalLineStart < windowStart;

    if (this.bufferedBytes === 0) {
      return { text: "", truncated: this.truncated, lastLineTruncated };
    }

    let combined = Buffer.concat(this.chunks, this.bufferedBytes);
    if (this.truncated) {
      let start = 0;
      while (start < combined.length && (combined[start]! & 0xc0) === 0x80) {
        start += 1;
      }
      if (start > 0) {
        combined = combined.subarray(start);
      }
    }

    return {
      text: combined.toString("utf8"),
      truncated: this.truncated,
      lastLineTruncated,
    };
  }
}

function isProcessGroupAlive(pid: number): boolean {
  if (process.platform === "win32" || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return errnoCode(error) === "EPERM";
  }
}

function killProcessGroup(child: ChildProcess, pid: number | undefined, sig: NodeJS.Signals): void {
  if (process.platform !== "win32" && typeof pid === "number" && pid > 0) {
    try {
      process.kill(-pid, sig);
      return;
    } catch (error) {
      if (errnoCode(error) === "ESRCH") {
        return;
      }
      try {
        child.kill(sig);
      } catch {
        return;
      }
      return;
    }
  }
  try {
    child.kill(sig);
  } catch {
    return;
  }
}

async function checkCwdWithGuards(
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: true } | { ok: false; timedOut: boolean; aborted: boolean; spawnErrorCode: string | null }> {
  if (signal?.aborted) {
    return { ok: false, timedOut: false, aborted: true, spawnErrorCode: "ABORTED" };
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const done = (
      result: { ok: true } | { ok: false; timedOut: boolean; aborted: boolean; spawnErrorCode: string | null },
    ) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };

    const onAbort = () => {
      done({ ok: false, timedOut: false, aborted: true, spawnErrorCode: "ABORTED" });
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    timer = setTimeout(() => {
      timer = null;
      done({ ok: false, timedOut: true, aborted: false, spawnErrorCode: null });
    }, Math.max(1, timeoutMs));
    unrefTimer(timer);

    void stat(cwd).then(
      (st) => {
        if (!st.isDirectory()) {
          done({ ok: false, timedOut: false, aborted: false, spawnErrorCode: "ENOTDIR" });
        } else {
          done({ ok: true });
        }
      },
      (error) => {
        done({
          ok: false,
          timedOut: false,
          aborted: false,
          spawnErrorCode: errnoCode(error) ?? "CWD_MISSING",
        });
      },
    );
  });
}

export async function runScriptCommand(input: ScriptRunnerInput): Promise<ScriptRunnerResult> {
  const startMs = Date.now();
  const timeoutMs = Math.max(1, Math.floor(input.timeoutMs));
  const killGraceMs = Math.max(50, Math.floor(input.killGraceMs ?? DEFAULT_KILL_GRACE_MS));
  const deadlineMs = startMs + timeoutMs;

  const cwdCheck = await checkCwdWithGuards(input.cwd, timeoutMs, input.signal);
  if (!cwdCheck.ok) {
    return {
      stdout: "",
      stderr: "",
      stdoutTruncated: false,
      lastLineTruncated: false,
      stderrTruncated: false,
      exitCode: null,
      signal: null,
      timedOut: cwdCheck.timedOut,
      aborted: cwdCheck.aborted,
      spawnErrorCode: cwdCheck.spawnErrorCode,
      durationMs: Math.max(0, Date.now() - startMs),
    };
  }

  if (input.signal?.aborted) {
    return {
      stdout: "",
      stderr: "",
      stdoutTruncated: false,
      lastLineTruncated: false,
      stderrTruncated: false,
      exitCode: null,
      signal: null,
      timedOut: false,
      aborted: true,
      spawnErrorCode: "ABORTED",
      durationMs: Math.max(0, Date.now() - startMs),
    };
  }

  const remainingTimeoutMs = deadlineMs - Date.now();
  if (remainingTimeoutMs <= 0) {
    return {
      stdout: "",
      stderr: "",
      stdoutTruncated: false,
      lastLineTruncated: false,
      stderrTruncated: false,
      exitCode: null,
      signal: null,
      timedOut: true,
      aborted: false,
      spawnErrorCode: null,
      durationMs: Math.max(0, Date.now() - startMs),
    };
  }

  const env = buildSanitizedScriptEnv(input);

  return new Promise<ScriptRunnerResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let terminating = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;

    const stdoutTail = new BoundedTailBuffer(MAX_SCRIPT_OUTPUT_BYTES);
    const stderrTail = new BoundedTailBuffer(MAX_SCRIPT_OUTPUT_BYTES);

    let child: ChildProcess;
    try {
      child = spawn(input.command, [...input.args], {
        cwd: input.cwd,
        shell: false,
        detached: process.platform !== "win32",
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({
        stdout: "",
        stderr: "",
        stdoutTruncated: false,
        lastLineTruncated: false,
        stderrTruncated: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        aborted: false,
        spawnErrorCode: errnoCode(error) ?? "SPAWN_ERROR",
        durationMs: Math.max(0, Date.now() - startMs),
      });
      return;
    }

    const childPid = child.pid;

    const cleanupMainTimers = () => {
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (settleTimer !== null) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      if (killTimer !== null && (!terminating || childPid === undefined || !isProcessGroupAlive(childPid))) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      input.signal?.removeEventListener("abort", onAbort);
    };

    const finish = (
      payload: Pick<ScriptRunnerResult, "exitCode" | "signal" | "timedOut" | "aborted" | "spawnErrorCode">,
    ) => {
      if (settled) return;
      settled = true;
      cleanupMainTimers();
      const outRes = stdoutTail.finish();
      const errRes = stderrTail.finish();
      resolve({
        stdout: outRes.text,
        stderr: errRes.text,
        stdoutTruncated: outRes.truncated,
        lastLineTruncated: outRes.lastLineTruncated,
        stderrTruncated: errRes.truncated,
        durationMs: Math.max(0, Date.now() - startMs),
        ...payload,
      });
    };

    const terminate = () => {
      if (terminating) return;
      terminating = true;
      killProcessGroup(child, childPid, "SIGTERM");
      killTimer = setTimeout(() => {
        killTimer = null;
        if (childPid !== undefined && isProcessGroupAlive(childPid)) {
          killProcessGroup(child, childPid, "SIGKILL");
        } else if (!settled) {
          killProcessGroup(child, childPid, "SIGKILL");
        }
      }, killGraceMs);
      unrefTimer(killTimer);

      settleTimer = setTimeout(() => {
        settleTimer = null;
        if (settled) return;
        killProcessGroup(child, childPid, "SIGKILL");
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish({
          exitCode: null,
          signal: "SIGKILL",
          timedOut,
          aborted,
          spawnErrorCode: null,
        });
      }, killGraceMs + FINAL_SETTLE_BUFFER_MS);
      unrefTimer(settleTimer);
    };

    const onAbort = () => {
      aborted = true;
      terminate();
    };

    if (input.signal) {
      if (input.signal.aborted) {
        aborted = true;
        terminate();
      } else {
        input.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    timeoutTimer = setTimeout(() => {
      timeoutTimer = null;
      timedOut = true;
      terminate();
    }, remainingTimeoutMs);
    unrefTimer(timeoutTimer);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutTail.push(chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail.push(chunk);
    });

    child.once("error", (error) => {
      finish({
        exitCode: null,
        signal: null,
        timedOut,
        aborted,
        spawnErrorCode: errnoCode(error) ?? "SPAWN_ERROR",
      });
    });

    child.once("close", (code, sig) => {
      finish({
        exitCode: code,
        signal: sig,
        timedOut,
        aborted,
        spawnErrorCode: null,
      });
    });
  });
}
