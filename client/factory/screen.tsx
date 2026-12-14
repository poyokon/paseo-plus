import { useWorkspaceLayout, type PluginScreenProps, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { ScrollView, SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { View } from "react-native";
import { FACTORY_ROLE_LABELS, FACTORY_SCREEN_ID, type FactoryRun } from "../../shared/factory";
import { FactoryButton, FactoryCard, factoryStyles, FactoryTag, FactoryText, FactoryErrorBoundary, FactoryNotices, factoryReadOnly } from "./ui";
import { needsUserAttention, stageTitle, runTitle, isActiveRun, newestRunsFirst, runStatusPresentation } from "./model";
import { FactoryGateCard, FactoryPermissionCard } from "./panel";
import { openFactoryPanel, useFactoryFeed, useFactorySnapshot } from "./store";

export function FactorySidebarItem({ theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  const snapshot = useFactorySnapshot();
  const gates = snapshot?.runs.filter(needsUserAttention).length ?? 0;
  return <SidebarRow icon="Factory" label="软件工厂" active={currentScreen?.screenId === FACTORY_SCREEN_ID}
    onPress={() => openScreen({ screenId: FACTORY_SCREEN_ID })}
    trailing={gates > 0 ? <FactoryTag theme={theme} label={String(gates)} icon="ShieldCheck" tone="warning" /> : null} />;
}

function OverviewRun({ theme, layout, host, navigation, run, readOnly }: PluginScreenProps & { run: FactoryRun; readOnly: boolean }) {
  const [openGate, setOpenGate] = useState<string | null>(null);
  const workspaceLayout = useWorkspaceLayout(run.workspaceId);
  const toast = useToast();
  const gate = run.pendingGate;
  const [label, tone] = runStatusPresentation(run);
  const expanded = gate !== null && openGate === gate.id;

  function openWorkspace() {
    try {
      openFactoryPanel(workspaceLayout, run.id);
    } catch {
      toast.show("看板暂时不可用，请从工作区重试", { variant: "warning" });
    }
    navigation?.openWorkspace({ workspaceId: run.workspaceId, serverId: host.id });
  }

  return (
    <FactoryCard theme={theme} compact={layout.compact} tone={needsUserAttention(run) ? tone : undefined}>
      <View style={factoryStyles.row}>
        <FactoryTag theme={theme} label={label} tone={tone} />
        <FactoryText theme={theme} kind="title">{runTitle(run)}</FactoryText>
      </View>
      <FactoryText theme={theme} kind="small" tone="muted">{[run.projectName, run.workspaceName].filter(Boolean).join(" / ")}</FactoryText>
      <FactoryText theme={theme}>
        {stageTitle(run, run.currentStageId)} · {FACTORY_ROLE_LABELS[run.currentRole]}{run.reworkCount > 0 ? ` · 返工 ${run.reworkCount} / ${run.maxAutoRework}` : ""}
      </FactoryText>
      <FactoryText theme={theme} kind="small" tone="muted">更新于 {new Date(run.updatedAt).toLocaleString()}</FactoryText>
      <View style={factoryStyles.row}>
        <FactoryButton theme={theme} icon="FolderOpen" label="打开看板" onPress={openWorkspace} />
        {gate && <FactoryButton theme={theme} icon="ShieldCheck" label={expanded ? "收起审批" : gate.title}
          onPress={() => setOpenGate(expanded ? null : gate.id)} />}
      </View>
      {run.pendingPermission && <FactoryErrorBoundary key={run.pendingPermission.permissionId} label="待授权" theme={theme}>
        <FactoryPermissionCard overview host={host} theme={theme} layout={layout} navigation={navigation} run={run} readOnly={readOnly} />
      </FactoryErrorBoundary>}
      {expanded && gate && <FactoryErrorBoundary key={gate.id} label="待确认" theme={theme}>
        <FactoryGateCard theme={theme} layout={layout} run={run} readOnly={readOnly} />
      </FactoryErrorBoundary>}
    </FactoryCard>
  );
}

export function FactoryOverviewScreen(props: PluginScreenProps) {
  const { theme, layout } = props;
  const feed = useFactoryFeed();
  const { snapshot } = feed;
  const runs = [...(snapshot?.runs ?? [])].sort(newestRunsFirst);
  const sections = [
    { title: "待我处理（授权 / 确认 / 阻塞）", runs: runs.filter(needsUserAttention) },
    { title: "进行中", runs: runs.filter(run => !needsUserAttention(run) && isActiveRun(run)) },
    { title: "历史流水线", runs: runs.filter(run => !needsUserAttention(run) && !isActiveRun(run)) },
  ];

  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={{
      padding: layout.compact ? 12 : 24, width: "100%", maxWidth: 1000, alignSelf: "center", gap: 20,
    }}>
      <FactoryNotices theme={theme} feed={feed} />
      {snapshot && runs.length === 0 && <FactoryText theme={theme} tone="muted">
        暂无流水线。在工作区中打开「软件工厂」开始任务。
      </FactoryText>}
      {sections.filter(section => section.runs.length > 0).map(section => (
        <View key={section.title} style={factoryStyles.stack}>
          <View style={factoryStyles.row}>
            <FactoryText theme={theme} kind="title">{section.title}</FactoryText>
            <FactoryTag theme={theme} label={String(section.runs.length)} tone="muted" />
          </View>
          {section.runs.map(run => <OverviewRun key={run.id} {...props} run={run} readOnly={factoryReadOnly(feed)} />)}
        </View>
      ))}
    </ScrollView>
  );
}
