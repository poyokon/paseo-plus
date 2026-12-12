import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";

const DEFAULT_DIR_NAME = ".paseo-plus";

export function pluginDataDir(home = homedir()): string {
  const override = process.env.PASEO_PLUS_DATA_DIR?.trim();
  return override || join(home, DEFAULT_DIR_NAME);
}

export function pluginDataFile(fileName: string): string {
  return join(pluginDataDir(), fileName);
}

export function formatDisplayPath(filePath: string): string {
  const home = homedir();
  if (filePath === home) return "~";
  const prefix = home.endsWith(sep) ? home : `${home}${sep}`;
  if (filePath.startsWith(prefix)) {
    return `~${sep}${filePath.slice(prefix.length)}`;
  }
  return filePath;
}

export async function writeTextAtomic(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

export async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await writeTextAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`);
}
