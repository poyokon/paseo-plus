import { useRpc, useHosts, useWorkspace, useWorkspaceLayout, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { View } from "react-native";
import { factoryPermissionShownRpc, FACTORY_ROLE_LABELS, type FactoryTimelineData } from "../../shared/factory";
import { FactoryButton, FactoryCard, FactoryFormattedText, FactoryGhostButton, factoryStyles, FactoryTag, FactoryText } from "./ui";
import { formatRunStageSummary, FACTORY_COPY, isWorkspaceArchived, needsUserAttention, runStatusPresentation } from "./model";
import { openFactoryPanel, useFactoryFeed } from "./store";

const isLiveWorkspace = (item: { readonly archivingAt: string | null }) => !item.archivingAt;

export function FactoryTimelineCard({ item, theme, host }: PluginTimelineItemProps<FactoryTimelineData>) {
  const data = item.data;
  const shown = useRpc(factoryPermissionShownRpc);
  const eventKey = data.pendingPermission?.eventKey;
  const workspaceLayout = useWorkspaceLayout(data.workspaceId);
  const toast = useToast();
  const feed = useFactoryFeed();
  const hosts = useHosts();
  const [showSummary, setShowSummary] = useState(false);
  const liveWorkspace = useWorkspace(data.workspaceId, isLiveWorkspace);
  const hostOnline = hosts.some(entry => entry.serverId === host.id && entry.status === "online") ||
    feed.connectionState === "connected";
  const archived = isWorkspaceArchived(liveWorkspace, hostOnline);
  const run = feed.snapshot?.runs.find(entry => entry.id === data.runId && entry.workspaceId === data.workspaceId);
  const [label, tone] = runStatusPresentation(data);
  const attention = needsUserAttention(data);
  const summary = data.summary?.trim() || "";
  const urgentLabel = data.pendingPermission
    ? `${FACTORY_ROLE_LABELS[data.pendingPermission.role]}待授权：${data.pendingPermission.title}`
    : data.pendingGateTitle ?? null;
  const stageSummary = formatRunStageSummary(
    run
      ? {
        ...data,
        issuePlatform: run.issuePlatform,
        prUrl: run.prUrl,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
        completedAt: run.completedAt,
      }
      : data,
  );
  const metaParts = [stageSummary, urgentLabel].filter(Boolean).join(" · ");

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
    <FactoryCard theme={theme} compact tone={tone === "danger" || tone === "warning" ? tone : undefined}>
      <FactoryText theme={theme} kind="title" lines={2}>{data.title}</FactoryText>
      <View style={factoryStyles.row} key={run?.pendingPermission?.eventKey === eventKey ? eventKey : undefined} onLayout={() => {
        const key = eventKey;
        if (key && run?.pendingPermission?.eventKey === key && !run.permissionEvents?.some(e => e.key === key && e.timelineAt)) {
          void shown({ runId: run.id, key, surface: "timeline" }).catch(() => {});
        }
      }}>
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          <FactoryTag theme={theme} icon="Factory" label={label} tone={tone} />
          {archived && <FactoryTag theme={theme} icon="Archive" label="已归档" tone="muted" />}
        </View>
        <FactoryButton
          theme={theme}
          size="sm"
          variant={attention ? "primary" : undefined}
          icon={attention ? "ShieldCheck" : archived ? "FileText" : "Factory"}
          label={attention ? FACTORY_COPY.ctaReview : FACTORY_COPY.ctaBoard}
          onPress={openRecord}
        />
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <FactoryText theme={theme} kind="small" tone={attention ? "warning" : "muted"} lines={3}>{metaParts}</FactoryText>
        </View>
        {summary ? (
          <FactoryGhostButton
            theme={theme}
            label={showSummary ? "收起汇报" : "主管汇报"}
            icon={showSummary ? "ChevronUp" : "ChevronDown"}
            active={showSummary}
            onPress={() => setShowSummary(!showSummary)}
          />
        ) : null}
      </View>
      {showSummary && summary ? (
        <View style={factoryStyles.stack}>
          <FactoryFormattedText theme={theme} text={summary} kind="small" />
        </View>
      ) : null}
    </FactoryCard>
  );
}
