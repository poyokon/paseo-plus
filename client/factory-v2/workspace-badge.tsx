import type { PluginWorkspaceRowBadgeItemProps } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { summarizeWorkspaceBadgeV2 } from "./model";
import { useWorkspaceFactoryV2Run } from "./store";

export function FactoryV2WorkspaceBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  const badge = summarizeWorkspaceBadgeV2(useWorkspaceFactoryV2Run(workspaceId));
  return badge ? <WorkspaceRowBadge {...badge} /> : null;
}
