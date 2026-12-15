import { SectionHeader } from "../ui/primitives";
import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useCallback, useState } from "react";
import { AccessibilityInfo, Animated, View } from "react-native";
import { FACTORY_STAGE_META, factorySettings, type FactoryOverviewSnapshot, type FactoryRun } from "../../shared/factory";
import { FactoryButton, FactoryCard, factoryStyles, FactoryTag, FactoryText, toneColor, useOpenAgent } from "./ui";
import { useFactoryClock } from "./store";
import {
  buildRosterCards, formatStageElapsedLabel, runStatusPresentation, stageTitle, type FactoryTone,
} from "./model";

const AGENT_STATUS: Record<string, [string, FactoryTone]> = {
  initializing: ["启动中", "info"],
  starting: ["启动中", "info"],
  running: ["运行中", "info"],
  permission: ["等待授权", "warning"],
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

export function FactoryRoster({
  theme, layout, navigation, run, snapshot, hostId, overview = false, workspaceArchived = false,
}: Pick<PluginSurfaceProps, "theme" | "layout" | "navigation"> & {
  run: FactoryRun;
  snapshot: FactoryOverviewSnapshot;
  hostId?: string;
  overview?: boolean;
  workspaceArchived?: boolean;
}) {
  const openAgent = useOpenAgent(run.workspaceId, navigation, hostId, overview, workspaceArchived);
  const settings = useSettings(factorySettings);
  const [expanded, setExpanded] = useState(false);
  const now = useFactoryClock(run.status === "running" || run.status === "waiting_gate");
  const cards = buildRosterCards(run, snapshot.profiles,
    settings.status === "ready" ? settings.values.roleProfileIds : {}, now, snapshot.roleBindings);
  const active = cards.filter(card => card.current || card.stageId || card.agentId)
    .sort((a, b) => Number(b.current) - Number(a.current));
  const idle = cards.filter(card => !active.includes(card));
  const visible = expanded ? [...active, ...idle] : active;

  return (
    <FactoryCard theme={theme} compact={layout.compact}>
      <SectionHeader theme={theme} title="团队岗位">
        <FactoryTag theme={theme} label={`显示 ${visible.length} / ${cards.length}`} tone="muted" />
      </SectionHeader>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "stretch", gap: 8 }}>
        {visible.map(card => {
          const agentId = card.agentId;
          const [label, tone] = card.current
            ? runStatusPresentation(run)
            : card.status ? AGENT_STATUS[card.status] ?? [card.status, "muted"] as const : ["待分派", "muted"] as const;
          const elapsedLabel = !card.stageId
            ? null
            : card.current && card.stageId === run.currentStageId && run.status === "waiting_gate"
              ? formatStageElapsedLabel(run, card.stageId, now)
              : card.elapsed === "—" || (FACTORY_STAGE_META[card.stageId].isGate && card.elapsed === "0 秒")
                ? null
                : card.elapsed;
          return (
            <View key={card.role} style={{
              flexBasis: layout.compact ? "100%" : 208, flexGrow: 1, flexShrink: 1, maxWidth: "100%", minWidth: 0,
              gap: 8, padding: 12, borderRadius: 8, borderLeftWidth: card.current ? 3 : 0,
              borderColor: card.current ? toneColor(theme, tone) : theme.colors.border,
              backgroundColor: card.current ? theme.colors.surface2 : theme.colors.surface0,
            }}>
              <View style={factoryStyles.row}>
                <Icon name={card.icon} size={17} color={card.current ? toneColor(theme, tone) : theme.colors.foreground} />
                <FactoryText theme={theme}>{card.label}</FactoryText>
                {card.current && run.status !== "paused" && <RolePulse color={toneColor(theme, tone)} native={layout.platform !== "web"} />}
                <FactoryTag theme={theme} label={label} tone={tone} />
              </View>
              <FactoryText theme={theme} kind="small" lines={1} tone="muted">
                预设 · {card.profileName ?? card.binding}
              </FactoryText>
              {card.model && <FactoryText theme={theme} kind="small" lines={2} selectable>
                {card.provider ? `${card.provider} / ` : ""}{card.model}
              </FactoryText>}
              {card.stageId && <FactoryText theme={theme} kind="small" tone="muted">
                {stageTitle(run, card.stageId)}{elapsedLabel ? ` · ${elapsedLabel}` : ""}
              </FactoryText>}
              {agentId && !workspaceArchived && (!overview || Boolean(navigation)) && (
                <FactoryButton theme={theme} size="sm" label="查看对话" icon="MessagesSquare" onPress={() => openAgent(agentId)} />
              )}
            </View>
          );
        })}
      </View>
      {idle.length > 0 && <FactoryButton theme={theme} label={expanded ? "收起待命岗位" : `展开待命岗位（${idle.length}）`}
        onPress={() => setExpanded(!expanded)} />}
    </FactoryCard>
  );
}
