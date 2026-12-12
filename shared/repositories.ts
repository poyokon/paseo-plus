import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const repositoryKey = "paseo-plus.repository";
export const isolationKey = "paseo-plus.isolation";
export const repositoryContainers = ["app", "apps"];
export const repositoryIsolation = z.enum(["local", "worktree"]);

function isDirectoryName(name: string) {
  return Boolean(name) && name !== "." && name !== ".." && !/[\\\0]/u.test(name);
}

export const repositoryPath = z.string().refine((path) => {
  const parts = path.split("/");
  return parts.every(isDirectoryName)
    && (parts.length === 1 || (parts.length === 2 && repositoryContainers.includes(parts[0])));
}, "仓库路径必须位于项目目录或它的 app、apps 目录内。");

export const listRepositories = defineRpc({
  name: "repositories.list",
  input: z.object({ projectId: z.string().min(1) }),
  output: z.object({ repositories: z.array(repositoryPath) }),
});
