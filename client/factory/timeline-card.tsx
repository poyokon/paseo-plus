import { useWorkspaceLayout, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { View } from "react-native";
import { FACTORY_ROLE_LABELS, FACTORY_STAGE_META, type FactoryTimelineData } from "../../shared/factory";
import { FactoryButton, FactoryCard, factoryStyles, FactoryTag, FactoryText } from "./ui";
import { runStatusPresentation, stageTitle } from "./model";
import { openFactoryPanel, useFactorySnapshot } from "./store";

export function FactoryTimelineCard({ item, theme, layout }: PluginTimelineItemProps<FactoryTimelineData>) {
  const data = item.data;
  const workspaceLayout = useWorkspaceLayout(data.workspaceId);
  const toast = useToast();
  const run = useFactorySnapshot()?.runs.find(item => item.id === data.runId && item.workspaceId === data.workspaceId);
  const stage = run ? stageTitle(run, data.currentStageId) : FACTORY_STAGE_META[data.currentStageId].title;
  const [label, tone] = runStatusPresentation(data);
  return (
    <FactoryCard theme={theme} compact={layout.compact} tone={tone === "danger" || tone === "warning" ? tone : undefined}>
      <View style={factoryStyles.row}>
        <FactoryTag theme={theme} icon="Factory" label={label} tone={tone} />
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
        <FactoryButton theme={theme} icon="Factory" label="打开工厂看板" onPress={() => {
          try {
            openFactoryPanel(workspaceLayout, data.runId);
          } catch (error) {
            toast.error(error instanceof Error ? error.message : String(error));
          }
        }} />
      </View>
    </FactoryCard>
  );
}
