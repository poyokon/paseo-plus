import { spawn } from "node:child_process";
import { constants, accessSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { devNull, homedir, tmpdir } from "node:os";
import { basename, delimiter, isAbsolute, join } from "node:path";
import { z } from "zod";

export function agyPath() {
  if (process.platform === "win32") return;
  for (const dir of [join(homedir(), ".local", "bin"), ...(process.env.PATH ?? "").split(delimiter)]) {
    if (!isAbsolute(dir)) continue;
    const path = join(dir, "agy");
    try { accessSync(path, constants.X_OK); return path; } catch {}
  }
}

const models = z.object({
  sessionId: z.uuid(),
  models: z.object({ currentModelId: z.string(), availableModels: z.array(z.object({ modelId: z.string() })) }),
});
const config = z.array(z.object({ id: z.string(), currentValue: z.unknown() }));

export async function acpImage(executable: string, modelId: string, text: string, data: string, signal: AbortSignal,
  root = join(homedir(), ".gemini")) {
  signal.throwIfAborted();
  const profile = await mkdtemp(join(root, "paseo-vision-"));
  let cwd: string | undefined;
  try {
    cwd = await mkdtemp(join(tmpdir(), "paseo-vision-"));
    const directory = cwd;
    signal.throwIfAborted();
    return await new Promise<string>((resolve, reject) => {
      const child = spawn(executable, ["acp", "--app-data-dir", basename(profile), "--sandbox",
        "--include-default-customizations=false", "--disable-telemetry", "--log-file", devNull, "--cli_log_file", devNull],
        { cwd: directory, detached: true, stdio: ["pipe", "pipe", "ignore"] });
      let sessionId = "", answer = "", pending = "";
      let bytes = 0, expected = 0;
      let failed = false, selected = false, acknowledged = false, completed = false;
      const stop = () => {
        failed = true;
        if (child.pid && child.exitCode === null) {
          try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
        }
      };
      child.once("error", stop);
      child.stdin.on("error", stop);
      child.stdout.on("error", stop);
      signal.addEventListener("abort", stop, { once: true });
      child.once("close", code => {
        signal.removeEventListener("abort", stop);
        if (failed || signal.aborted || code !== 0 || !completed || pending.trim() || !answer.trim()) reject(new Error());
        else resolve(answer.trim());
      });
      const send = (id: number, method: string, params: object) => {
        expected = id;
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      };
      function prompt() {
        if (selected && acknowledged && expected < 4) send(4, "session/prompt", { sessionId, prompt: [
          { type: "text", text }, { type: "image", mimeType: "image/png", data },
        ] });
      }
      function receive(line: string) {
        const { id, method, result, params, error, jsonrpc } = JSON.parse(line);
        if (completed || jsonrpc !== "2.0" || error || (method && id !== undefined)) return stop();
        if (method) {
          if (method !== "session/update" || params.sessionId !== sessionId) return;
          const update = params.update;
          if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") return stop();
          if (update.sessionUpdate === "config_option_update") {
            const options = config.parse(update.configOptions);
            const model = options.find(o => o.id === "model")?.currentValue;
            const effort = options.find(o => o.id === "thought_level")?.currentValue;
            if (typeof model !== "string" || (modelId !== model && modelId !== model + "-" + effort)) return stop();
            selected = true;
            prompt();
          }
          if (update.sessionUpdate === "agent_message_chunk") {
            if (expected !== 4 || update.content.type !== "text" || typeof update.content.text !== "string") return stop();
            answer += update.content.text;
            if (answer.length > 6000) stop();
          }
          return;
        }
        if (id !== expected || !result) return stop();
        if (id === 1) {
          if (result.agentCapabilities?.promptCapabilities?.image !== true) return stop();
          send(2, "session/new", { cwd: directory, mcpServers: [] });
        } else if (id === 2) {
          const session = models.parse(result);
          sessionId = session.sessionId;
          if (!session.models.availableModels.some(m => m.modelId === modelId)) return stop();
          selected = session.models.currentModelId === modelId;
          if (selected) { acknowledged = true; prompt(); }
          else send(3, "session/set_model", { sessionId, modelId });
        } else if (id === 3) {
          acknowledged = true;
          prompt();
        } else if (id === 4) {
          if (result.stopReason !== "end_turn") return stop();
          send(5, "session/close", { sessionId });
        } else if (id === 5) {
          completed = true;
          child.stdin.end();
        }
      }
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if ((bytes += Buffer.byteLength(chunk)) > 1024 * 1024) return stop();
        const lines = (pending + chunk).split("\n");
        pending = lines.pop()!;
        try {
          for (const line of lines) if (!failed && line.trim()) receive(line);
        } catch { stop(); }
      });
      send(1, "initialize", { protocolVersion: 1, clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false }, terminal: false,
      } });
    });
  } finally {
    await Promise.all([profile, ...(cwd ? [cwd] : [])].map(path => rm(path, { recursive: true, force: true, maxRetries: 3 })));
  }
}
