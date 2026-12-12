import { useNewWorkspace, useRpc } from "@getpaseo/plugin/client";
import { Combobox, Select } from "@getpaseo/plugin/client/ui";
import { skipToken, useQuery } from "@tanstack/react-query";
import { isolationKey, listRepositories, repositoryKey } from "../shared/repositories";

const projectDirectory = { id: "", label: "项目目录" };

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
      title="仓库"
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
      title="仓库隔离方式"
      icon="Layers"
      value={workspace.metadata[isolationKey] === "worktree" ? "worktree" : "local"}
      options={[
        { value: "local", label: "使用现有检出", description: "使用仓库目录和当前分支" },
        { value: "worktree", label: "新建 Worktree", description: "由 Paseo 创建独立检出和分支" },
      ]}
      onValueChange={({ value }) => workspace.setMetadata({ [isolationKey]: value })}
    />
  );
}
