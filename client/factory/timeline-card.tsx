import { useHosts, useWorkspace, useWorkspaceLayout, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { View } from "react-native";
import { FACTORY_ROLE_LABELS, FACTORY_STAGE_META, type FactoryTimelineData } from "../../shared/factory";
import { FactoryButton, FactoryCard, factoryStyles, FactoryTag, FactoryText } from "./ui";
import { isWorkspaceArchived, runStatusPresentation, stageTitle } from "./model";
import { openFactoryPanel, useFactoryFeed } from "./store";

const isLiveWorkspace = (item: { readonly archivingAt: string | null }) => !item.archivingAt;

export function FactoryTimelineCard({ item, theme, layout, host }: PluginTimelineItemProps<FactoryTimelineData>) {
  const data = item.data;
  const workspaceLayout = useWorkspaceLayout(data.workspaceId);
  const toast = useToast();
  const feed = useFactoryFeed();
  const hosts = useHosts();
  const liveWorkspace = useWorkspace(data.workspaceId, isLiveWorkspace);
  const hostOnline = hosts.some(entry => entry.serverId === host.id && entry.status === "online") ||
    feed.connectionState === "connected";
  const archived = isWorkspaceArchived(liveWorkspace, hostOnline);
  const run = feed.snapshot?.runs.find(entry => entry.id === data.runId && entry.workspaceId === data.workspaceId);
  const stage = run ? stageTitle(run, data.currentStageId) : FACTORY_STAGE_META[data.currentStageId].title;
  const [label, tone] = runStatusPresentation(data);

  function openRecord() {
    if (archived) {
      if (!feed.openOverview(data.runId)) {
        toast.show("请从侧栏「软件工厂」查看该流水线记录", { variant: "info" });
      }
      return;
    }
    try {
      openFactoryPanel(workspaceLayout, data.runId);
    } catch (error) {
      if (!feed.openOverview(data.runId)) {
        toast.error(error instanceof Error ? error.message : String(error));
      }
    }
  }

  return (
    <FactoryCard theme={theme} compact={layout.compact} tone={tone === "danger" || tone === "warning" ? tone : undefined}>
      <View style={factoryStyles.row}>
        <FactoryTag theme={theme} icon="Factory" label={label} tone={tone} />
        {archived && <FactoryTag theme={theme} icon="Archive" label="工作区已归档" tone="muted" />}
        <FactoryText theme={theme}>{data.title}</FactoryText>
      </View>
      <FactoryText theme={theme} kind="small" tone="muted">
        {stage} · {FACTORY_ROLE_LABELS[data.currentRole]}
        {data.reworkCount > 0 ? ` · 返工 ${data.reworkCount} / ${data.maxAutoRework}` : ""}
      </FactoryText>
      {data.summary && <FactoryText theme={theme} lines={layout.compact ? 3 : 4}>{data.summary}</FactoryText>}
      {data.pendingPermission && <FactoryTag theme={theme} icon="ShieldCheck" tone="warning"
        label={`${FACTORY_ROLE_LABELS[data.pendingPermission.role]}待授权 · ${data.pendingPermission.title}`} />}
      {data.pendingGateTitle && <FactoryTag theme={theme} label={data.pendingGateTitle} tone="warning" icon="ShieldCheck" />}
      <View style={factoryStyles.row}>
        <FactoryButton theme={theme} icon={archived ? "FileText" : "Factory"} label={archived ? "查看工厂记录" : "打开工厂看板"} onPress={openRecord} />
      </View>
    </FactoryCard>
  );
}
