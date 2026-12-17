import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  defineAgentTool,
  type AgentToolDefinition,
  type AgentToolResult,
  type PluginServerContext,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  createSecretRpc,
  decideSecretUseRpc,
  formatSecretPlaceholder,
  listSecretsRpc,
  revokeAllSecretsRpc,
  revokeSecretRpc,
  watchSecretsSub,
} from "../../shared/secret-input";
import { redactSecrets, SecretVault, type SecretVaultOptions } from "./vault";

export const SECRET_INPUT_PROMPT_MARKER = "[paseo-plus:secret-input]";

const MAX_OUTPUT_BYTES = 65_536;
const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
const MAX_EXEC_TIMEOUT_MS = 60_000;
const KILL_GRACE_MS = 2_000;

const SECRET_SYSTEM_PROMPT = [
  SECRET_INPUT_PROMPT_MARKER,
  "Never ask the user to paste credentials into chat; tell them to use the secret input panel instead.",
  "Call paseo_secret_list only when the user explicitly states they provided a session secret, includes a {{secret:...}} reference, or authorizes checking session credentials. Never probe paseo_secret_list during read-only diagnostics or after unrelated authentication failures.",
  "Use references such as {{secret:<id>.<field>}} only for the task the user requested.",
  "paseo_secret_exec, paseo_secret_write_file and paseo_secret_materialize require approval in the secret input panel.",
  "Tell the user to review the pending operation there. Prefer stdin or environment variables. Never print credentials.",
  "paseo_secret_read returns plaintext only if the user enabled one-time reading. Never repeat the result.",
].join("\n");

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface ExecResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  redactedCount: number;
}

async function runSecretExec(options: {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  stdin?: string;
  timeoutMs: number;
  signal: AbortSignal;
  secretsToRedact: readonly string[];
}): Promise<ExecResult> {
  return await new Promise<ExecResult>((resolvePromise, rejectPromise) => {
    options.signal.throwIfAborted();
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const terminateChild = () => {
      if (child.killed || child.exitCode !== null) return;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        if (child.exitCode === null) {
          child.kill("SIGKILL");
        }
      }, KILL_GRACE_MS);
      (killTimer as unknown as { unref?: () => void }).unref?.();
    };

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      terminateChild();
    }, options.timeoutMs);
    (timeoutHandle as unknown as { unref?: () => void }).unref?.();

    const onAbort = () => {
      terminateChild();
    };
    options.signal.addEventListener("abort", onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timeoutHandle);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      options.signal.removeEventListener("abort", onAbort);
    };

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_OUTPUT_BYTES) {
        stdoutTruncated = true;
        return;
      }
      const remaining = MAX_OUTPUT_BYTES - stdoutBytes;
      if (chunk.length > remaining) {
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes += remaining;
        stdoutTruncated = true;
      } else {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= MAX_OUTPUT_BYTES) {
        stderrTruncated = true;
        return;
      }
      const remaining = MAX_OUTPUT_BYTES - stderrBytes;
      if (chunk.length > remaining) {
        stderrChunks.push(chunk.subarray(0, remaining));
        stderrBytes += remaining;
        stderrTruncated = true;
      } else {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    child.stdin.on("error", () => undefined);
    if (options.stdin !== undefined) {
      child.stdin.end(options.stdin, "utf8");
    } else {
      child.stdin.end();
    }

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      const scrubbed = redactSecrets(errorMessage(error), options.secretsToRedact);
      rejectPromise(new Error(scrubbed.text));
    });

    child.on("close", (exitCode, exitSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      const rawStdout = stdoutTruncated ? "[output omitted]" : Buffer.concat(stdoutChunks).toString("utf8");
      const rawStderr = stderrTruncated ? "[output omitted]" : Buffer.concat(stderrChunks).toString("utf8");
      const scrubbedStdout = redactSecrets(rawStdout, options.secretsToRedact);
      const scrubbedStderr = redactSecrets(rawStderr, options.secretsToRedact);
      resolvePromise({
        exitCode,
        signal: exitSignal,
        timedOut,
        stdout: scrubbedStdout.text,
        stderr: scrubbedStderr.text,
        stdoutTruncated,
        stderrTruncated,
        redactedCount: scrubbedStdout.redactedCount + scrubbedStderr.redactedCount,
      });
    });
  });
}

export function createSecretAgentTools(vault: SecretVault): AgentToolDefinition[] {
  const listTool = defineAgentTool({
    name: "paseo_secret_list",
    title: "List session encrypted secrets",
    description:
      "List temporary encrypted credentials bound to this agent session. Call only when the user has provided a session secret or explicitly authorized inspecting session credentials; do not probe during read-only diagnostics or after unrelated authentication failures. Returns metadata, field names, placeholder references, and policies without ever exposing plaintext values.",
    input: z.object({}),
    async execute(_input, context): Promise<AgentToolResult> {
      const snapshot = vault.list(context.agent.id);
      const entries = snapshot.secrets.map((secret) => ({
        id: secret.id,
        label: secret.label,
        kind: secret.kind,
        fieldNames: secret.fieldNames,
        placeholders: secret.fieldNames.map((fieldName) =>
          secret.fieldNames.length === 1 && fieldName === "value"
            ? formatSecretPlaceholder(secret.id)
            : formatSecretPlaceholder(secret.id, fieldName),
        ),
        expiresAt: secret.expiresAt,
        oneTime: secret.oneTime,
        allowPlaintextRead: secret.allowPlaintextRead,
        useCount: secret.useCount,
      }));
      return {
        text:
          entries.length === 0
            ? "No active encrypted secrets in this session."
            : JSON.stringify({ secrets: entries }, null, 2),
        structuredContent: { secrets: entries },
      };
    },
  });

  const execTool = defineAgentTool({
    name: "paseo_secret_exec",
    title: "Run command with blind secret injection",
    description:
      "Run a command after user confirmation. Pass session credential references in env or stdin. Redaction of output is best effort. Do not print secrets.",
    input: z.object({
      command: z.string().trim().min(1).describe("Executable name or path (no shell interpolation)."),
      args: z.array(z.string()).default([]).describe("Non-sensitive arguments only. Use env or stdin for secret values."),
      env: z
        .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string())
        .optional()
        .describe("Additional environment variables; placeholders in values are resolved securely."),
      stdin: z
        .string()
        .optional()
        .describe("Optional UTF-8 stdin payload; placeholders are resolved securely."),
      cwd: z
        .string()
        .optional()
        .describe("Working directory (relative to agent cwd or absolute). Defaults to agent cwd."),
      timeoutMs: z
        .number()
        .int()
        .min(1000)
        .max(MAX_EXEC_TIMEOUT_MS)
        .default(DEFAULT_EXEC_TIMEOUT_MS)
        .describe("Execution timeout in milliseconds (1000-60000)."),
    }),
    async execute(input, context): Promise<AgentToolResult> {
      const targetCwd = resolve(context.agent.cwd, input.cwd || ".");
      if (input.args.some((arg) => arg.includes("{{secret:"))) {
        return { text: "Use env or stdin for secret references. Process arguments are visible.", isError: true };
      }
      const envKeys = input.env ? Object.keys(input.env) : [];
      const envTemplates = envKeys.map((key) => input.env?.[key] ?? "");
      const hasStdin = input.stdin !== undefined;
      const batchTemplates = [...envTemplates, ...(hasStdin ? [input.stdin ?? ""] : [])];
      try {
        await vault.requestUse(context.agent.id, "exec", {
          command: input.command, args: input.args, cwd: targetCwd, env: input.env, stdin: input.stdin,
          timeoutMs: input.timeoutMs,
        }, batchTemplates, context.signal);
        const resolved = vault.resolveBatch(context.agent.id, batchTemplates);
        const childEnv: Record<string, string | undefined> = Object.create(null);
        for (const key of ["PATH", "HOME", "USERPROFILE", "SystemRoot", "TEMP", "TMP", "TMPDIR", "LANG"]) {
          if (process.env[key] !== undefined) childEnv[key] = process.env[key];
        }
        envKeys.forEach((key, i) => { childEnv[key] = resolved.values[i]; });
        const result = await runSecretExec({
          command: input.command,
          args: input.args,
          cwd: targetCwd,
          env: childEnv,
          stdin: hasStdin ? resolved.values[envKeys.length] : undefined,
          timeoutMs: input.timeoutMs,
          signal: context.signal,
          secretsToRedact: resolved.secretValues,
        });

        const summaryLines = [
          `exitCode: ${result.exitCode ?? "null"}${result.signal ? ` (signal ${result.signal})` : ""}${result.timedOut ? " [TIMED OUT]" : ""}`,
        ];
        if (result.redactedCount > 0) {
          summaryLines.push(`redactedOccurrences: ${result.redactedCount}`);
        }
        if (result.stdout.length > 0) {
          summaryLines.push(
            `stdout${result.stdoutTruncated ? " (truncated)" : ""}:\n${result.stdout}`,
          );
        }
        if (result.stderr.length > 0) {
          summaryLines.push(
            `stderr${result.stderrTruncated ? " (truncated)" : ""}:\n${result.stderr}`,
          );
        }

        return {
          text: summaryLines.join("\n"),
          structuredContent: result,
          isError: result.timedOut || result.exitCode !== 0,
        };
      } catch {
        return {
          text: "Command failed or was not approved. Use a valid session reference in env or stdin.",
          isError: true,
        };
      }
    },
  });

  const writeFileTool = defineAgentTool({
    name: "paseo_secret_write_file",
    title: "Write file with blind secret substitution",
    description:
      "Write a template with session credential references to a persistent owner-only file after the user confirms the destination. The file outlives revocation.",
    input: z.object({
      path: z.string().trim().min(1).describe("Target file path (relative to agent cwd or absolute)."),
      content: z.string().describe("File content template containing `{{secret:...}}` placeholders."),
      mode: z.union([z.literal(0o400), z.literal(0o600)]).default(0o600),
      overwrite: z
        .boolean()
        .default(false)
        .describe("Set true to overwrite an existing file. Defaults to false."),
    }),
    async execute(input, context): Promise<AgentToolResult> {
      const targetPath = resolve(context.agent.cwd, input.path);
      const exists = async () => !input.overwrite && await fileExists(targetPath);
      const collision = { text: "Target already exists. Explicit approval is required to overwrite it.", isError: true };
      const tempPath = `${targetPath}.${randomUUID()}.tmp`;
      let ownsTemp = false;
      try {
        if (await exists()) return collision;
        await vault.requestUse(context.agent.id, "write", {
          path: targetPath, overwrite: input.overwrite, mode: input.mode.toString(8), content: input.content,
        }, [input.content], context.signal);
        if (await exists()) return collision;
        context.signal.throwIfAborted();
        await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
        const handle = await open(tempPath, "wx", input.mode);
        ownsTemp = true;
        try {
          context.signal.throwIfAborted();
          const batch = vault.resolveBatch(context.agent.id, [input.content]);
          const payload = Buffer.from(batch.values[0], "utf8");
          try {
            await handle.writeFile(payload, { signal: context.signal });
          } finally {
            payload.fill(0);
          }
        } finally {
          await handle.close();
        }
        context.signal.throwIfAborted();
        if (input.overwrite) {
          await rename(tempPath, targetPath);
          ownsTemp = false;
        } else {
          await link(tempPath, targetPath);
        }
        return {
          text: `Wrote an owner-only file to ${targetPath}.`,
          structuredContent: { path: targetPath, mode: `0${input.mode.toString(8)}` },
        };
      } catch {
        return { text: "File write failed or was not approved.", isError: true };
      } finally {
        if (ownsTemp) await unlink(tempPath).catch(() => undefined);
      }
    },
  });

  const materializeTool = defineAgentTool({
    name: "paseo_secret_materialize",
    title: "Materialize secret into ephemeral 0600 file",
    description:
      "After user approval, write one field to a private 0600 temporary file. Return only its path and expiry. The plugin removes temporary files on expiry, revocation, or session close.",
    input: z.object({
      secretId: z.string().trim().min(1).describe("Secret ID (e.g. sec_...)."),
      field: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("Field name for multi-field secrets (e.g. password, username)."),
      ttlSeconds: z
        .number()
        .int()
        .min(10)
        .max(300)
        .default(120)
        .describe("Lifetime of the temporary file in seconds (10-300, default 120)."),
    }),
    async execute(input, context): Promise<AgentToolResult> {
      try {
        const reference = formatSecretPlaceholder(input.secretId, input.field);
        await vault.requestUse(context.agent.id, "materialize", {
          reference, ttlSeconds: input.ttlSeconds,
        }, [reference], context.signal);
        const result = await vault.materializeField(
          context.agent.id,
          input.secretId,
          input.field,
          input.ttlSeconds,
          context.signal,
        );
        return {
          text: `Materialized secret to temporary 0600 file: ${result.path} (expires ${result.expiresAt}). Do not print its contents to stdout.`,
          structuredContent: result,
        };
      } catch (error) {
        return {
          text: errorMessage(error),
          isError: true,
        };
      }
    },
  });

  const readOnceTool = defineAgentTool({
    name: "paseo_secret_read",
    title: "Read one-time plaintext secret (opt-in only)",
    description:
      "Read a secret's plaintext ONCE and remove it from the vault. Only works when the user explicitly enabled one-time plaintext read for that secret (e.g. for external MCP tools or browser form filling). Never repeat the secret in responses.",
    input: z.object({
      secretId: z.string().trim().min(1).describe("Secret ID (e.g. sec_...)."),
      field: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe("Optional single field name to read; omit to read all fields of this secret."),
    }),
    async execute(input, context): Promise<AgentToolResult> {
      try {
        const result = vault.readPlaintextOnce(context.agent.id, input.secretId, input.field);
        return {
          text: JSON.stringify(
            {
              secretId: result.secretId,
              label: result.label,
              burned: true,
              warning: "The vault entry has been removed. Do not echo or log these values.",
              fields: result.fields,
            },
            null,
            2,
          ),
          structuredContent: {
            secretId: result.secretId,
            label: result.label,
            burned: true,
            fields: result.fields,
          },
        };
      } catch (error) {
        return {
          text: errorMessage(error),
          isError: true,
        };
      }
    },
  });

  return [listTool, execTool, writeFileTool, materializeTool, readOnceTool];
}

export function registerSecretInput(
  server: PluginServerContext,
  options?: SecretVaultOptions,
): () => Promise<void> {
  const vault = new SecretVault(options);
  const agentTools = createSecretAgentTools(vault);

  server.handle(createSecretRpc, (input) => vault.create(input));
  server.handle(decideSecretUseRpc, ({ agentId, id, approve }) => ({
    accepted: vault.decide(agentId, id, approve),
  }));
  server.handle(listSecretsRpc, ({ agentId }) => vault.list(agentId));
  server.handle(revokeSecretRpc, async ({ agentId, secretId }) => ({
    revoked: await vault.revoke(agentId, secretId),
  }));
  server.handle(revokeAllSecretsRpc, async ({ agentId }) => ({
    count: await vault.revokeAll(agentId),
  }));
  server.handle(watchSecretsSub, ({ agentId }, { push, signal }) => {
    if (signal.aborted) return;
    const stop = vault.subscribe(agentId, (snapshot) => {
      void Promise.resolve(push(snapshot)).catch(() => undefined);
    });
    signal.addEventListener("abort", stop, { once: true });
  });

  const removeOpenHook = server.addHook("agent.open.before", async ({ request }) => {
    if (request.purpose === "history" || request.background || request.labels?.["paseo-plus.factory-run"]) {
      return;
    }

    const capabilities = (request as typeof request & {
      capabilities?: { tools?: boolean; disabledTools?: readonly string[]; appendSystemPrompt?: boolean };
    }).capabilities;
    if (capabilities?.tools === false) return;
    const blocked = new Set([...(capabilities?.disabledTools ?? []), ...request.tools.map((tool) => tool.name)]);
    const missingTools = agentTools.filter((tool) => !blocked.has(tool.name));
    if (!missingTools.length) return;
    const prompt = request.appendSystemPrompt ?? [];
    const addPrompt = capabilities?.appendSystemPrompt !== false &&
      !prompt.some((chunk) => chunk.includes(SECRET_INPUT_PROMPT_MARKER));
    return {
      ...request,
      ...(addPrompt ? { appendSystemPrompt: [...prompt, SECRET_SYSTEM_PROMPT] } : {}),
      tools: [...request.tools, ...missingTools],
    };
  });

  const removeCloseHook = server.addHook("agent.close.after", async ({ agent }) => {
    await vault.revokeAll(agent.id);
  });

  const removeArchiveHook = server.addHook("agent.archive.after", async ({ agent }) => {
    await vault.revokeAll(agent.id);
  });

  return async () => {
    removeOpenHook();
    removeCloseHook();
    removeArchiveHook();
    await vault.dispose();
  };
}
