import { useNewWorkspace, useRpc } from "@getpaseo/plugin/client";
import { Combobox, Select } from "@getpaseo/plugin/client/ui";
import { skipToken, useQuery } from "@tanstack/react-query";
import { isolationKey, listRepositories, repositoryKey } from "../shared/repositories";

const projectDirectory = { id: "", label: "使用项目根目录" };

export function RepositoryField() {
  const workspace = useNewWorkspace();
  const list = useRpc(listRepositories);
  const projectId = workspace.project?.id;
  const query = useQuery({
    queryKey: ["paseo-plus", "repositories", workspace.host.id, projectId],
    queryFn: projectId && workspace.isolation === "local" ? () => list({ projectId }) : skipToken,
    retry: false,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
  });

  const selected = workspace.metadata[repositoryKey];
  const value = typeof selected === "string" ? { id: selected, label: selected } : null;
  const hasOptions = Boolean(query.data?.repositories.length);
  if (!projectId || (typeof selected !== "string" && !hasOptions && !query.isError)) {
    return null;
  }

  return (
    <Combobox
      title="工作仓库"
      icon="GitBranch"
      value={value}
      disabled={workspace.isolation !== "local"}
      search={async ({ query: input }) => {
        const needle = input.trim().toLowerCase();
        if (query.error && typeof selected !== "string") throw query.error;
        return [
          projectDirectory,
          ...(query.data?.repositories ?? []).map((name) => ({ id: name, label: name })),
        ].filter((item) => item.label.toLowerCase().includes(needle));
      }}
      onSelect={({ item }) => workspace.setMetadata({
        [repositoryKey]: item.id || null,
        [isolationKey]: null,
      })}
    />
  );
}

export function RepositoryIsolationField() {
  const workspace = useNewWorkspace();
  if (typeof workspace.metadata[repositoryKey] !== "string") return null;

  return (
    <Select<"local" | "worktree">
      title="工作区隔离"
      icon="Layers"
      value={workspace.metadata[isolationKey] === "worktree" ? "worktree" : "local"}
      options={[
        { value: "local", label: "当前分支", description: "直接在所选仓库目录中工作" },
        { value: "worktree", label: "独立工作树", description: "由 Paseo 新建 worktree 和分支，保留当前目录" },
      ]}
      onValueChange={({ value }) => workspace.setMetadata({ [isolationKey]: value })}
    />
  );
}
