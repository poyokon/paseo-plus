import { isInsightsProject } from "../../shared/insights";
import {
  useNewWorkspace,
  useProjects,
  useSettings,
  type PluginHostProps,
} from "@getpaseo/plugin/client";
import { useLayoutEffect, useMemo, useRef, type ComponentRef } from "react";
import { Platform, View } from "react-native";
import { botsSettings } from "../../shared/bots";
import { hideNewWorkspaceBotProjects } from "../web";
import {
  buildBotProjectDisplayNameIndex,
  isBotWorkspaceProjectPath,
  isDedicatedBotProject,
  normalizeBotProjectPath,
} from "./model";
import { useBotHosts, useBotList } from "./store";

export function BotProjectPickerFilter(props: PluginHostProps) {
  const workspace = useNewWorkspace();
  if (Platform.OS !== "web" || workspace.host.id !== props.host.id) return null;
  return <BotProjectPickerFilterEffect key={props.host.id} hostId={props.host.id} />;
}

function BotProjectPickerFilterEffect({ hostId }: { hostId: string }) {
  const anchorRef = useRef<ComponentRef<typeof View>>(null);
  const hosts = useBotHosts();
  const { snapshot } = useBotList();
  const botSettings = useSettings(botsSettings);
  const botWorkspaceRoot = botSettings.status === "ready" ? botSettings.values.workspaceRoot : null;
  const botSharedProjectId = botSettings.status === "ready" ? botSettings.values.projectId : null;
  const botsHostId = snapshot?.hostId ?? hostId;
  const botProjectIndex = useMemo(
    () => buildBotProjectDisplayNameIndex(snapshot?.bots ?? [], botWorkspaceRoot, botSharedProjectId),
    [snapshot?.bots, botWorkspaceRoot, botSharedProjectId],
  );

  const hiddenProjectGroups = useProjects({
    hosts: [hostId],
    where: (project) =>
      isInsightsProject(project, hosts) ||
      isDedicatedBotProject(
        { id: project.ref.id, hostId: project.hostId, displayName: project.displayName, rootPath: project.rootPath },
        botProjectIndex,
        botsHostId,
      ) ||
      (botsHostId === hostId && isBotWorkspaceProjectPath(project.rootPath, botWorkspaceRoot)),
    groupBy: (project) => ({
      key: project.ref.id,
      title: project.rootPath,
    }),
  });

  const target = useMemo(() => {
    const projectIds = new Set<string>();
    const rootPaths = new Set<string>();
    for (const group of hiddenProjectGroups) {
      if (group.key) projectIds.add(group.key);
      const normalized = group.title ? normalizeBotProjectPath(group.title) : "";
      if (normalized) rootPaths.add(normalized);
    }
    return { hostId, projectIds, rootPaths };
  }, [hostId, hiddenProjectGroups]);

  useLayoutEffect(
    () => hideNewWorkspaceBotProjects(Platform.OS, anchorRef.current, target),
    [target],
  );

  return (
    <View
      ref={anchorRef}
      pointerEvents="none"
      style={{ position: "absolute", width: 0, height: 0 }}
    />
  );
}
