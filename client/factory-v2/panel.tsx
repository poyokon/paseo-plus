import {
  useWorkspace,
  useWorkspaceLayout,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import { Button, Card, Notice, StatusDot, row } from "../ui/primitives";
import { createUiTokens, font, space, stroke } from "../ui/tokens";
import { FactoryV2Drawers } from "./drawers";
import { FactoryV2FocusCard, FactoryV2PhaseStepper } from "./focus-cards";
import { pickWorkspaceRunV2, runStatusBadgeV2, runTitleV2 } from "./model";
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

  const targetRun = pinnedRunId ? feed.runs.find((item) => item.id === pinnedRunId) ?? null : null;
  const workspaceRun = pickWorkspaceRunV2(feed.runs, workspaceId);
  const run = targetRun ?? workspaceRun;
  const readOnly = feed.connectionState !== "connected" || Boolean(feed.error);
  const status = run ? runStatusBadgeV2(run) : null;

  function handleOpenAgent(agentId: string) {
    try {
      workspaceLayout.open(
        { panelId: "paseo/agent", params: { agentId } },
        { placement: { type: "beside" } },
      );
    } catch {
      if (navigation) {
        navigation.openAgent({ agentId, serverId: host.id });
      } else {
        toast.error("无法打开对应会话");
      }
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
          <Notice theme={theme} tone="warning" message={`连接状态异常：${feed.error}`}>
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
            <Text style={{ color: t.muted, fontSize: font.body }}>正在加载任务…</Text>
          </Card>
        ) : run && status ? (
          <>
            <View style={{ ...row, justifyContent: "space-between" }}>
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Text
                  numberOfLines={1}
                  style={{
                    color: t.foreground,
                    fontSize: font.title,
                    fontWeight: "700",
                    flexShrink: 1,
                  }}
                >
                  {runTitleV2(run)}
                </Text>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                  <StatusDot theme={theme} tone={status.tone} size={6} />
                  <Text numberOfLines={1} style={{ color: t.muted, fontSize: font.small, flexShrink: 1 }}>
                    {status.label} · {run.projectName || workspace?.projectDisplayName || "项目"}
                  </Text>
                </View>
              </View>
              <View style={row}>
                {run.activeAgentId ? (
                  <Button
                    theme={theme}
                    size="sm"
                    variant="ghost"
                    icon="MessageSquare"
                    label=""
                    accessibilityLabel="打开当前会话"
                    onPress={() => handleOpenAgent(run.activeAgentId!)}
                  />
                ) : null}
                <Button
                  theme={theme}
                  size="sm"
                  variant="ghost"
                  icon="ExternalLink"
                  label="总览"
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

            <FactoryV2PhaseStepper theme={theme} run={run} compact={layout.compact} />

            <FactoryV2FocusCard
              theme={theme}
              run={run}
              readOnly={readOnly}
              onOpenAgent={handleOpenAgent}
            />

            <FactoryV2Drawers key={run.id} theme={theme} run={run} />
          </>
        ) : (
          <Card theme={theme} style={{ borderWidth: stroke.thin, borderColor: t.border }}>
            <View style={{ alignItems: "flex-start", gap: space.md, paddingVertical: space.sm }}>
              <View style={row}>
                <Icon name="Factory" size={18} color={t.muted} />
                <Text style={{ color: t.foreground, fontSize: font.title, fontWeight: "700" }}>
                  这个工作区还没有任务
                </Text>
              </View>
              <Text style={{ color: t.muted, fontSize: font.body, lineHeight: 21 }}>
                基于{workspace?.projectDisplayName ? `「${workspace.projectDisplayName}」` : "当前项目"}自动在独立分支上完成规划、修改和检查，最后由你验收。
              </Text>
              <View style={row}>
                <Button
                  theme={theme}
                  variant="primary"
                  icon="Plus"
                  label="为当前项目新建任务"
                  disabled={readOnly}
                  onPress={() => setStartOpen(true)}
                />
                <Button
                  theme={theme}
                  variant="ghost"
                  icon="ExternalLink"
                  label="打开总览"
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
        }}
      />
    </View>
  );
}
