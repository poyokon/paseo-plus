import { execFile } from "node:child_process";
import type { Dirent } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { repositoryContainers, repositoryPath } from "../shared/repositories";

const runGit = promisify(execFile);
const scanConcurrency = 8;

export async function directoryProjectRoot(projectId: string, { paseo }: PluginHandlerContext) {
  const { projects } = await paseo.projects.list();
  const project = projects.find((entry) => entry.projectId === projectId);
  return project && project.projectKind !== "git" ? realpath(project.projectRootPath) : null;
}

export async function childRepository(root: string, selection: string) {
  if (!repositoryPath.safeParse(selection).success) return null;
  const parts = selection.split("/");
  const path = resolve(root, ...parts);
  if (relative(root, path) !== join(...parts)) return null;

  try {
    if (!(await lstat(path)).isDirectory()) return null;
    const marker = await lstat(join(path, ".git"));
    if ((!marker.isFile() && !marker.isDirectory()) || (await realpath(path)) !== path) {
      return null;
    }
    const { stdout } = await runGit("git", ["rev-parse", "--show-toplevel"], {
      cwd: path,
      timeout: 2_000,
      windowsHide: true,
    });
    const topLevel = await realpath(stdout.replace(/\r?\n$/u, ""));
    return topLevel === path ? path : null;
  } catch {
    return null;
  }
}

async function scanDirectory(root: string, entries: Dirent[], prefix = "") {
  const directories = entries.filter((entry) => entry.isDirectory());
  const repositories: string[] = [];
  for (let start = 0; start < directories.length; start += scanConcurrency) {
    const batch = directories.slice(start, start + scanConcurrency);
    const selections = batch.map(({ name }) => prefix + name);
    const paths = await Promise.all(selections.map((selection) => childRepository(root, selection)));
    selections.forEach((selection, index) => {
      if (paths[index]) repositories.push(selection);
    });
  }
  return repositories;
}

export async function listProjectRepositories(root: string) {
  const entries = await readdir(root, { withFileTypes: true });
  const repositories = await scanDirectory(root, entries);
  for (const container of repositoryContainers) {
    if (!entries.some((entry) => entry.name === container && entry.isDirectory())
      || repositories.includes(container)) continue;
    const path = join(root, container);
    const canonical = await realpath(path).catch(() => null);
    if (canonical !== path) continue;
    const children = await readdir(path, { withFileTypes: true }).catch(() => []);
    repositories.push(...await scanDirectory(root, children, container + "/"));
  }
  return repositories.sort((left, right) => left.localeCompare(right));
}
