import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Fragment, useState } from "react";
import { Pressable, View } from "react-native";
import { FACTORY_ROLE_LABELS, type FactoryRun, type FactoryStageId } from "../../shared/factory";
import { buildFlowGrid, buildFlowView, stageTitle } from "./model";
import { FactoryCard, factoryStyles, FactoryTag, FactoryText, toneColor, type FactoryTheme } from "./ui";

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
        borderWidth: item.current || selected ? 2 : 1, borderRadius: 9,
        padding: 10, opacity: pressed ? 0.8 : 1,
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
  const flow = buildFlowView(run);
  const { rows, tileWidth, connectorWidth, columns } = buildFlowGrid(flow, width, layout.compact);

  return (
    <FactoryCard theme={theme} compact={layout.compact}>
      <FactoryText theme={theme} kind="title">交付进度</FactoryText>
      <View onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)} style={{ paddingBottom: 8 }}>
        {width <= 0 ? <FactoryText theme={theme} tone="muted">正在布局交付进度…</FactoryText> :
          rows.map(({ items, nextRowConnector }, row) => (
          <Fragment key={items[0].node.id}>
            <View style={{ flexDirection: row % 2 ? "row-reverse" : "row", alignItems: "stretch" }}>
              {items.map(({ node, index, connector }) => (
                <Fragment key={node.id}>
                  <StageTile theme={theme} item={node} index={index} width={tileWidth}
                    selected={node.id === selected} onSelect={() => onSelect(node.id)} />
                  {connector && <View style={{ width: connectorWidth, alignItems: "center", justifyContent: "center" }}>
                    <Icon name={row % 2 ? "ArrowLeft" : "ArrowRight"} size={16} color={toneColor(theme, connector.tone)} />
                  </View>}
                </Fragment>
              ))}
            </View>
            {nextRowConnector && <FlowRowConnector color={toneColor(theme, nextRowConnector.tone)}
              tileWidth={tileWidth} right={columns > 1 && row % 2 === 0} />}
          </Fragment>
        ))}
      </View>
      {(run.reworkCount > 0 || run.currentStageId === "rework") && <View style={factoryStyles.stack}>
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
        {flow.rework.summary && <FactoryText theme={theme} tone="warning">最近驳回 · {flow.rework.summary}</FactoryText>}
      </View>}
    </FactoryCard>
  );
}

function FlowRowConnector({ color, tileWidth, right }: {
  color: string;
  tileWidth: number | undefined;
  right: boolean;
}) {
  return (
    <View pointerEvents="none" style={{ width: tileWidth, alignSelf: right ? "flex-end" : "flex-start", alignItems: "center" }}>
      <View style={{ width: 2, height: 6, backgroundColor: color }} />
      <Icon name="ArrowDown" size={18} color={color} />
    </View>
  );
}
