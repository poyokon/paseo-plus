import { useSettings, useWorkspaceLayout, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useState } from "react";
import { AccessibilityInfo, Animated, View } from "react-native";
import { FACTORY_STAGE_META, factorySettings, type FactoryOverviewSnapshot, type FactoryRun } from "../../shared/factory";
import { FactoryButton, FactoryCard, factoryStyles, FactoryTag, FactoryText, toneColor } from "./flowchart";
import { buildRosterCards, runStatusPresentation, type FactoryTone } from "./model";

const AGENT_STATUS: Record<string, [string, FactoryTone]> = {
  initializing: ["启动中", "info"],
  starting: ["启动中", "info"],
  running: ["运行中", "info"],
  permission: ["等待权限", "warning"],
  idle: ["空闲", "muted"],
  error: ["出错", "danger"],
  failed: ["失败", "danger"],
  closed: ["已关闭", "muted"],
  completed: ["已完成", "success"],
};

function RolePulse({ color, native }: { color: string; native: boolean }) {
  const [opacity] = useState(() => new Animated.Value(1));
  const attach = useCallback((view: View | null) => {
    if (!view) return;
    let mounted = true;
    let observed = false;
    const animation = Animated.loop(Animated.sequence([
      Animated.timing(opacity, { toValue: 0.4, duration: 650, useNativeDriver: native, isInteraction: false }),
      Animated.timing(opacity, { toValue: 1, duration: 650, useNativeDriver: native, isInteraction: false }),
    ]));
    function sync(reduce: boolean) {
      animation.stop();
      animation.reset();
      if (!reduce) animation.start();
    }
    const subscription = AccessibilityInfo.addEventListener?.("reduceMotionChanged", reduce => {
      observed = true;
      sync(reduce);
    });
    void AccessibilityInfo.isReduceMotionEnabled?.().then(reduce => {
      if (mounted && !observed) sync(reduce);
    }).catch(() => {});
    return () => {
      mounted = false;
      subscription?.remove();
      animation.stop();
    };
  }, [native, opacity]);
  return <Animated.View ref={attach} style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: color, opacity }} />;
}

export function FactoryRoster({ theme, layout, navigation, run, snapshot }: Pick<PluginSurfaceProps, "theme" | "layout" | "navigation"> & {
  run: FactoryRun;
  snapshot: FactoryOverviewSnapshot;
}) {
  const workspaceLayout = useWorkspaceLayout(run.workspaceId);
  const settings = useSettings(factorySettings);
  const toast = useToast();
  const cards = buildRosterCards(run, snapshot.profiles,
    settings.status === "ready" ? settings.values.roleProfileIds : {}, Date.now(), snapshot.roleBindings);

  function openAgent(agentId: string) {
    try {
      workspaceLayout.open({ panelId: "paseo/agent", params: { agentId } }, { placement: { type: "beside" } });
    } catch {
      if (navigation) navigation.openAgent({ agentId });
      else toast.error("无法打开岗位对话");
    }
  }

  return (
    <FactoryCard theme={theme} compact={layout.compact}>
      <FactoryText theme={theme} kind="title">团队角色墙</FactoryText>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "stretch", gap: 8 }}>
        {cards.map(card => {
          const agentId = card.agentId;
          const [label, tone] = card.current
            ? run.pendingPermission
              ? ["等待权限", "warning"] as const
              : run.status === "running" ? ["处理中", "info"] as const : runStatusPresentation(run.status)
            : card.status ? AGENT_STATUS[card.status] ?? [card.status, "muted"] as const : ["待分派", "muted"] as const;
          return (
            <View key={card.role} style={{
              flexBasis: layout.compact ? 126 : 170, flexGrow: 1, maxWidth: layout.compact ? undefined : 270,
              gap: 7, padding: 10, borderRadius: 9, borderWidth: card.current ? 2 : 1,
              borderColor: card.current ? toneColor(theme, tone) : theme.colors.border,
              backgroundColor: card.current ? theme.colors.surface2 : theme.colors.surface0,
            }}>
              <View style={factoryStyles.row}>
                <Icon name={card.icon} size={17} color={card.current ? toneColor(theme, tone) : theme.colors.foreground} />
                <FactoryText theme={theme}>{card.label}</FactoryText>
                {card.current && run.status !== "paused" && <RolePulse color={toneColor(theme, tone)} native={layout.platform !== "web"} />}
                <FactoryTag theme={theme} label={label} tone={tone} />
              </View>
              {settings.status === "ready" && <FactoryText theme={theme} kind="small" tone="muted">绑定 · {card.binding}</FactoryText>}
              {card.profileName && card.profileName !== card.binding &&
                <FactoryText theme={theme} kind="small">{card.profileName}</FactoryText>}
              {card.model && <FactoryText theme={theme} kind="small" selectable>
                {card.provider ? `${card.provider} / ` : ""}{card.model}
              </FactoryText>}
              {card.stageId && <FactoryText theme={theme} kind="small" tone="muted">
                {FACTORY_STAGE_META[card.stageId].title}{card.elapsed === "—" ? "" : ` · ${card.elapsed}`}
              </FactoryText>}
              {agentId && <FactoryButton theme={theme} label="查看对话" icon="MessagesSquare" onPress={() => openAgent(agentId)} />}
            </View>
          );
        })}
      </View>
    </FactoryCard>
  );
}
