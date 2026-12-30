import type { PluginProjectSnapshot } from "@getpaseo/plugin";
import { useProjects, type Query } from "@getpaseo/plugin/client";
import { useBotHosts } from "../bots/store";
import { isInsightsProject } from "../../shared/insights";

export function useVisibleProjects(query: Omit<Query<PluginProjectSnapshot>, "groupBy">) {
  const hosts = useBotHosts();
  return useProjects({
    ...query,
    where: project => !isInsightsProject(project, hosts) && (query.where?.(project) ?? true),
  });
}
