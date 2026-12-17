import {
  useWorkspace,
  useWorkspaceLayout,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Text, View } from "react-native";
import { Button, Card, Notice, row } from "../ui/primitives";
import { createUiTokens, font, space, stroke } from "../ui/tokens";
import { FactoryV2ArtifactBench } from "./artifact-bench";
import { buildRunSessionsV2, pickWorkspaceRunV2, runTitleV2 } from "./model";
import {
  FactoryV2SessionDetailView,
  RunSessionSwitcherBar,
} from "./session-detail";
import { FactoryV2StartModal } from "./start-modal";
import { factoryV2PanelRunId, useFactoryV2Feed } from "./store";

export function FactoryV2WorkspacePanel(props: PluginWorkspacePanelProps) {
  const workspaceLayout = useWorkspaceLayout(props.workspaceId);
  const target = factoryV2PanelRunId(workspaceLayout, props.tab.id);
  return (
    <FactoryV2PanelContent
      key={`${props.workspaceId}:${target ? `${target}:${props.revision}` : "current"}`}
      {...props}
      initialTargetRunId={target}
    />
  );
}

function FactoryV2PanelContent(
  props: PluginWorkspacePanelProps & { initialTargetRunId: string | null },
) {
  const { workspaceId, theme, layout, host, navigation, initialTargetRunId } = props;
  const t = createUiTokens(theme);
  const feed = useFactoryV2Feed();
  const toast = useToast();
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const workspace = useWorkspace(workspaceId);
  const [startOpen, setStartOpen] = useState(false);
  const [pinnedRunId, setPinnedRunId] = useState<string | null>(initialTargetRunId);
  const [selectedSessionAgentId, setSelectedSessionAgentId] = useState<string | null>(null);

  const targetRun = pinnedRunId ? feed.runs.find((item) => item.id === pinnedRunId) ?? null : null;
  const workspaceRun = pickWorkspaceRunV2(feed.runs, workspaceId);
  const run = targetRun ?? workspaceRun;
  const readOnly = feed.connectionState !== "connected" || Boolean(feed.error);
  const runSessions = useMemo(
    () => (run ? buildRunSessionsV2(run, feed.profiles, feed.slotBindings) : []),
    [run, feed.profiles, feed.slotBindings],
  );
  const activeSession = selectedSessionAgentId
    ? runSessions.find((item) => item.agentId === selectedSessionAgentId) ?? null
    : null;

  function handleOpenAgent(agentId: string) {
    if (navigation) {
      navigation.openAgent({ agentId, serverId: host.id });
      return;
    }
    try {
      workspaceLayout.open(
        { panelId: "paseo/agent", params: { agentId } },
        { placement: { type: "beside" } },
      );
    } catch {
      toast.error("无法打开对应会话");
    }
  }

  return (
    <View style={{ flex: 1, backgroundColor: t.surface0 }}>
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{
          gap: space.md,
          padding: layout.compact ? space.md : space.lg,
          maxWidth: 860,
          width: "100%",
          alignSelf: "center",
        }}
      >
        {feed.error ? (
          <Notice theme={theme} tone="warning" message={`连接异常：${feed.error}`}>
            <Button theme={theme} size="sm" icon="RefreshCw" label="刷新" onPress={() => void feed.refresh()} />
          </Notice>
        ) : null}

        {feed.actionError ? (
          <Notice theme={theme} tone="danger" message={feed.actionError}>
            <Button theme={theme} size="sm" variant="ghost" label="关闭" onPress={feed.clearActionError} />
          </Notice>
        ) : null}

        {!feed.snapshot && !feed.error ? (
          <Card theme={theme} compact style={{ borderWidth: stroke.thin, borderColor: t.border }}>
            <Text style={{ color: t.muted, fontSize: font.body }}>加载中…</Text>
          </Card>
        ) : run ? (
          <>
            <View style={{ ...row, justifyContent: "space-between" }}>
              <Text
                numberOfLines={1}
                style={{
                  color: t.foreground,
                  fontSize: font.title,
                  fontWeight: "700",
                  flex: 1,
                  minWidth: 0,
                }}
              >
                {runTitleV2(run)}
              </Text>
              <View style={row}>
                <Button
                  theme={theme}
                  size="sm"
                  variant="ghost"
                  icon="ExternalLink"
                  label="看板"
                  onPress={() => {
                    feed.openOverview(run.id);
                  }}
                />
                <Button
                  theme={theme}
                  size="sm"
                  variant="ghost"
                  icon="Plus"
                  label="新建"
                  disabled={readOnly}
                  onPress={() => setStartOpen(true)}
                />
              </View>
            </View>

            {runSessions.length > 0 && !activeSession ? (
              <RunSessionSwitcherBar
                theme={theme}
                sessions={runSessions}
                selectedAgentId={null}
                onSelectOverview={() => setSelectedSessionAgentId(null)}
                onSelectSession={(agentId) => setSelectedSessionAgentId(agentId)}
              />
            ) : null}

            {activeSession ? (
              <FactoryV2SessionDetailView
                key={`${run.id}:${activeSession.agentId}`}
                theme={theme}
                run={run}
                session={activeSession}
                allSessions={runSessions}
                readOnly={readOnly}
                onBackToRun={() => setSelectedSessionAgentId(null)}
                onSelectSession={(agentId) => setSelectedSessionAgentId(agentId)}
                onOpenAgent={handleOpenAgent}
              />
            ) : (
              <FactoryV2ArtifactBench
                key={run.id}
                theme={theme}
                run={run}
                readOnly={readOnly}
                sessions={runSessions}
                onSelectSession={(agentId) => setSelectedSessionAgentId(agentId)}
                onOpenAgent={handleOpenAgent}
              />
            )}
          </>
        ) : (
          <Card theme={theme} style={{ borderWidth: stroke.thin, borderColor: t.border }}>
            <View style={{ alignItems: "flex-start", gap: space.md, paddingVertical: space.sm }}>
              <View style={row}>
                <Icon name="Factory" size={18} color={t.muted} />
                <Text style={{ color: t.foreground, fontSize: font.title, fontWeight: "700" }}>
                  当前工作区暂无任务
                </Text>
              </View>
              <Text style={{ color: t.muted, fontSize: font.small }}>
                输入 /factory 委托任务，或点下方直接开始。
              </Text>
              <View style={row}>
                <Button
                  theme={theme}
                  variant="primary"
                  icon="Plus"
                  label="新建任务"
                  disabled={readOnly}
                  onPress={() => setStartOpen(true)}
                />
                <Button
                  theme={theme}
                  variant="ghost"
                  icon="ExternalLink"
                  label="打开看板"
                  onPress={() => {
                    feed.openOverview();
                  }}
                />
              </View>
            </View>
          </Card>
        )}
      </ScrollView>

      <FactoryV2StartModal
        theme={theme}
        hostId={host.id}
        open={startOpen}
        initialProjectId={workspace?.projectId ?? null}
        readOnly={readOnly}
        onOpenChange={setStartOpen}
        onStarted={(started) => {
          setPinnedRunId(started.id);
          setSelectedSessionAgentId(null);
        }}
      />
    </View>
  );
}
