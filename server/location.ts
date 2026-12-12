import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const field = "worktrees.root";
const bundledCli = "/Applications/Paseo.app/Contents/Resources/bin/paseo";

async function runCli(args: string[], home: string) {
  const cli = process.env.PASEO_CLI
    || (process.platform === "darwin" && existsSync(bundledCli) ? bundledCli : "paseo");
  const { stdout } = await run(cli, [...args, "--home", home, "--json"], {
    timeout: 8000,
    maxBuffer: 512 * 1024,
    windowsHide: true,
  });
  return JSON.parse(stdout);
}

async function daemonHome() {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  if (!isAbsolute(home)) throw new Error("Paseo 主目录必须是绝对路径。");

  const status = await runCli(["daemon", "status"], home).catch(() => null);
  if (status?.workerPid !== process.ppid && status?.pid !== process.ppid) {
    throw new Error("无法确认当前 daemon 的主目录。请检查该主机的 Paseo CLI 和 PASEO_HOME。");
  }
  return home;
}

async function readSavedLocation(home: string) {
  const result = await runCli(["daemon", "config", "get", field], home).catch(() => null);
  if (result?.set !== false && !(result?.set === true && typeof result.value === "string")) {
    throw new Error("无法读取 worktree 目录配置。请检查 Paseo 配置文件。");
  }
  return {
    root: result.set ? String(result.value) : null,
    defaultRoot: join(home, "worktrees"),
  };
}

export async function getLocation() {
  return readSavedLocation(await daemonHome());
}

export async function setLocation(root: string | null) {
  const home = await daemonHome();
  const before = await readSavedLocation(home);
  const value = root?.startsWith("~/") ? join(homedir(), root.slice(2)) : root;
  if (before.root === value) return { ...before, changed: false };

  const command = value === null
    ? ["daemon", "config", "unset", field]
    : ["daemon", "config", "set", field, JSON.stringify(value)];
  // The CLI can save successfully and then fail to reload. Confirm the stored value.
  await runCli(command, home).catch(() => undefined);
  const saved = await readSavedLocation(home);
  if (saved.root !== value) {
    throw new Error("目录设置未保存。请检查 Paseo 配置文件及其写入权限。");
  }
  return { ...saved, changed: true };
}
