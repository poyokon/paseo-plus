import type { PluginWorkspaceRowBadgeItemProps } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { summarizeWorkspaceBadge } from "./model";
import { useWorkspaceFactoryRun } from "./store";

export function FactoryWorkspaceBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  const badge = summarizeWorkspaceBadge(useWorkspaceFactoryRun(workspaceId));
  return badge ? <WorkspaceRowBadge {...badge} /> : null;
}
