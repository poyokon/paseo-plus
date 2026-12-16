import { SectionHeader } from "../ui/primitives";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Fragment, useState } from "react";
import { Pressable, View } from "react-native";
import { FACTORY_ROLE_LABELS, type FactoryRun, type FactoryStageId } from "../../shared/factory";
import { buildFlowGrid, buildFlowView, stageTitle } from "./model";
import {
  FactoryCard, FactoryFormattedText, FactoryGhostButton, factoryStyles, FactoryTag, FactoryText, toneColor,
  type FactoryTheme,
} from "./ui";

type FlowNode = ReturnType<typeof buildFlowView>["nodes"][number];

function StageTile({ theme, item, index, selected, onSelect, width }: {
  theme: FactoryTheme;
  item: FlowNode;
  index?: number;
  selected: boolean;
  onSelect(): void;
  width?: number;
}) {
  const { colors } = theme;
  const border = item.current ? toneColor(theme, item.tone) : selected ? colors.accent : colors.border;
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ selected }} onPress={onSelect}
      accessibilityLabel={`${item.title}，${FACTORY_ROLE_LABELS[item.role]}，${item.label}`}
      style={({ pressed }) => ({
        gap: 8, width, flexGrow: width ? 0 : 1, borderColor: border,
        borderWidth: selected ? 1 : 0, borderLeftWidth: item.current ? 3 : selected ? 1 : 0, borderRadius: 8,
        padding: 8, opacity: pressed ? 0.8 : 1,
        backgroundColor: selected || item.current ? colors.surface2 : colors.surface0,
      })}>
      <View style={factoryStyles.row}>
        {index !== undefined && <FactoryText theme={theme} kind="small" tone="muted">{String(index + 1).padStart(2, "0")}</FactoryText>}
        {item.gate && <Icon name="ShieldCheck" size={14} color={colors.statusWarning} />}
        <FactoryText theme={theme} kind="small" tone={item.current ? item.tone : "muted"}>
          {FACTORY_ROLE_LABELS[item.role]}
        </FactoryText>
      </View>
      <FactoryText theme={theme}>{item.title}</FactoryText>
      <FactoryTag theme={theme} label={item.label} tone={item.tone} />
    </Pressable>
  );
}

export function FactoryFlowchart({ theme, layout, run, selected, onSelect }: Pick<PluginHostProps, "layout"> & {
  theme: FactoryTheme;
  run: FactoryRun;
  selected: FactoryStageId;
  onSelect(id: FactoryStageId): void;
}) {
  const [width, setWidth] = useState(0);
  const [expandedReworkRunId, setExpandedReworkRunId] = useState<string | null>(null);
  const flow = buildFlowView(run);
  const { rows, tileWidth, connectorWidth, columns } = buildFlowGrid(flow, width, layout.compact);
  const hasRework = run.reworkCount > 0 || run.currentStageId === "rework";
  const showReworkHistory = expandedReworkRunId === run.id;
  const historicalReworkLabel = run.status === "completed"
    ? `历史返工 ${run.reworkCount} 轮（请核对复测证据）`
    : run.status === "canceled"
      ? `曾经历返工 ${run.reworkCount} 轮`
      : `历史返工 ${run.reworkCount} 轮`;

  return (
    <FactoryCard theme={theme} compact={layout.compact}>
      <SectionHeader theme={theme} title="交付进度">
        {run.specialist && <FactoryText theme={theme} tone="warning">架构专项复核 · 结束后等待决定</FactoryText>}
        <FactoryText theme={theme} tone="muted" kind="small">选择阶段查看详情</FactoryText>
      </SectionHeader>
      <View onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)} style={{ paddingBottom: 8 }}>
        {width <= 0 ? <FactoryText theme={theme} tone="muted">正在布局交付进度…</FactoryText> :
          rows.map(({ items, nextRowConnector }) => (
          <Fragment key={items[0].node.id}>
            <View style={{ flexDirection: "row", alignItems: "stretch" }}>
              {items.map(({ node, index, connector }) => (
                <Fragment key={node.id}>
                  <StageTile theme={theme} item={node} index={index} width={tileWidth}
                    selected={node.id === selected} onSelect={() => onSelect(node.id)} />
                  {connector && <View style={{ width: connectorWidth, alignItems: "center", justifyContent: "center" }}>
                    <Icon name="ArrowRight" size={16} color={toneColor(theme, connector.tone)} />
                  </View>}
                </Fragment>
              ))}
            </View>
            {nextRowConnector && <FlowRowConnector color={toneColor(theme, nextRowConnector.tone)} columns={columns} />}
          </Fragment>
        ))}
      </View>
      {hasRework && (flow.rework.active ? (
        <View style={factoryStyles.stack}>
          <View style={factoryStyles.row}>
            <FactoryTag theme={theme} label={`返工轮次 ${flow.rework.round}`}
              icon="RotateCcw" tone={run.reworkCount ? "warning" : "muted"} />
            {flow.rework.loops.map(loop => (
              <FactoryTag key={loop.from} theme={theme}
                label={`${stageTitle(run, loop.from)} ↺ ${stageTitle(run, loop.via)} → ${stageTitle(run, loop.to)}`}
                tone={loop.active ? "warning" : loop.used ? "info" : "muted"} />
            ))}
          </View>
          <StageTile theme={theme} item={flow.rework}
            selected={selected === "rework"} onSelect={() => onSelect("rework")} />
          {flow.rework.summary && <FactoryText theme={theme} tone="warning">最近拒绝 · {flow.rework.summary}</FactoryText>}
        </View>
      ) : (
        <View style={factoryStyles.stack}>
          <View style={factoryStyles.row}>
            <FactoryText theme={theme} kind="small" tone="muted">{historicalReworkLabel}</FactoryText>
            <FactoryGhostButton
              theme={theme}
              label={showReworkHistory ? "收起返工记录" : "展开返工记录"}
              icon={showReworkHistory ? "ChevronUp" : "ChevronDown"}
              active={showReworkHistory}
              onPress={() => setExpandedReworkRunId(showReworkHistory ? null : run.id)}
            />
          </View>
          {showReworkHistory && (
            <View style={factoryStyles.stack}>
              <View style={factoryStyles.row}>
                <FactoryTag theme={theme} label={`返工轮次 ${flow.rework.round}`} icon="RotateCcw" tone="muted" />
                {flow.rework.loops.filter(loop => loop.used).map(loop => (
                  <FactoryTag key={loop.from} theme={theme}
                    label={`${stageTitle(run, loop.from)} ↺ ${stageTitle(run, loop.via)} → ${stageTitle(run, loop.to)}`}
                    tone="muted" />
                ))}
              </View>
              <StageTile theme={theme} item={flow.rework}
                selected={selected === "rework"} onSelect={() => onSelect("rework")} />
              {flow.rework.summary && (
                <FactoryFormattedText theme={theme} kind="small" tone="muted" text={flow.rework.summary} boxed />
              )}
            </View>
          )}
        </View>
      ))}
    </FactoryCard>
  );
}

function FlowRowConnector({ color, columns }: {
  color: string;
  columns: number;
}) {
  if (columns <= 1) {
    return (
      <View pointerEvents="none" style={{ alignItems: "center", paddingVertical: 2 }}>
        <View style={{ width: 2, height: 6, backgroundColor: color }} />
        <Icon name="ArrowDown" size={16} color={color} />
      </View>
    );
  }
  return (
    <View pointerEvents="none" style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 4 }}>
      <View style={{ flex: 1, height: 1, backgroundColor: color, opacity: 0.35 }} />
      <Icon name="ChevronDown" size={14} color={color} />
      <View style={{ flex: 1, height: 1, backgroundColor: color, opacity: 0.35 }} />
    </View>
  );
}
