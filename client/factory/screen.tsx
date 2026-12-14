import { useWorkspaceLayout, type PluginScreenProps, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Loading, ScrollView, SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { View } from "react-native";
import { FACTORY_ROLE_LABELS, FACTORY_SCREEN_ID, FACTORY_STAGE_META, type FactoryRun } from "../../shared/factory";
import { FactoryButton, FactoryCard, factoryStyles, FactoryTag, FactoryText } from "./flowchart";
import { isActiveRun, newestRunsFirst, runStatusPresentation } from "./model";
import { FactoryGateCard } from "./panel";
import { openFactoryPanel, useFactoryFeed, useFactorySnapshot } from "./store";

export function FactorySidebarItem({ theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  const snapshot = useFactorySnapshot();
  const gates = snapshot?.runs.filter(run => run.pendingGate).length ?? 0;
  return <SidebarRow icon="Factory" label="软件工厂" active={currentScreen?.screenId === FACTORY_SCREEN_ID}
    onPress={() => openScreen({ screenId: FACTORY_SCREEN_ID })}
    trailing={gates > 0 ? <FactoryTag theme={theme} label={String(gates)} icon="ShieldCheck" tone="warning" /> : null} />;
}

function OverviewRun({ theme, layout, host, navigation, run, readOnly }: PluginScreenProps & { run: FactoryRun; readOnly: boolean }) {
  const [openGate, setOpenGate] = useState<string | null>(null);
  const workspaceLayout = useWorkspaceLayout(run.workspaceId);
  const toast = useToast();
  const gate = run.pendingGate;
  const [label, tone] = runStatusPresentation(run.status);
  const expanded = gate !== null && openGate === gate.id;

  function openWorkspace() {
    try {
      openFactoryPanel(workspaceLayout);
    } catch {
      toast.show("工厂面板暂时不可用，正在打开 Workspace", { variant: "warning" });
    }
    navigation?.openWorkspace({ workspaceId: run.workspaceId, serverId: host.id });
  }

  return (
    <FactoryCard theme={theme} compact={layout.compact} tone={gate ? "warning" : undefined}>
      <View style={factoryStyles.row}>
        <FactoryTag theme={theme} label={label} tone={tone} />
        <FactoryText theme={theme} kind="title">{run.title}</FactoryText>
      </View>
      <FactoryText theme={theme} kind="small" tone="muted">{[run.projectName, run.workspaceName].filter(Boolean).join(" / ")}</FactoryText>
      <FactoryText theme={theme}>
        {FACTORY_STAGE_META[run.currentStageId].title} · {FACTORY_ROLE_LABELS[run.currentRole]} · 返工 {run.reworkCount} / {run.maxAutoRework}
      </FactoryText>
      <FactoryText theme={theme} kind="small" tone="muted">更新于 {new Date(run.updatedAt).toLocaleString()}</FactoryText>
      <View style={factoryStyles.row}>
        {navigation && <FactoryButton theme={theme} icon="FolderOpen" label="打开 Workspace" onPress={openWorkspace} />}
        {gate && <FactoryButton theme={theme} icon="ShieldCheck" label={expanded ? "收起审批" : gate.title}
          onPress={() => setOpenGate(expanded ? null : gate.id)} />}
      </View>
      {expanded && gate && <FactoryGateCard key={gate.id} theme={theme} layout={layout} run={run} readOnly={readOnly} />}
    </FactoryCard>
  );
}

export function FactoryOverviewScreen(props: PluginScreenProps) {
  const { theme, layout } = props;
  const { snapshot, error } = useFactoryFeed();
  if (!snapshot && !error) return <Loading />;
  const runs = [...(snapshot?.runs ?? [])].sort(newestRunsFirst);
  const sections = [
    { title: "待审门禁", runs: runs.filter(run => run.pendingGate) },
    { title: "进行中", runs: runs.filter(run => !run.pendingGate && isActiveRun(run)) },
    { title: "历史流水线", runs: runs.filter(run => !isActiveRun(run)) },
  ];

  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={{
      padding: layout.compact ? 12 : 24, width: "100%", maxWidth: 1000, alignSelf: "center", gap: 20,
    }}>
      {error && <FactoryText theme={theme} tone="danger">实时更新中断 · {error}</FactoryText>}
      {snapshot && runs.length === 0 && <FactoryText theme={theme} tone="muted">
        暂无流水线。在 Workspace 中打开「软件工厂」开始任务。
      </FactoryText>}
      {sections.filter(section => section.runs.length > 0).map(section => (
        <View key={section.title} style={factoryStyles.stack}>
          <View style={factoryStyles.row}>
            <FactoryText theme={theme} kind="title">{section.title}</FactoryText>
            <FactoryTag theme={theme} label={String(section.runs.length)} tone="muted" />
          </View>
          {section.runs.map(run => <OverviewRun key={run.id} {...props} run={run} readOnly={Boolean(error)} />)}
        </View>
      ))}
    </ScrollView>
  );
}
