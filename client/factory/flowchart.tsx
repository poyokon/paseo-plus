import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { FACTORY_ROLE_LABELS, FACTORY_STAGE_META, type FactoryRun, type FactoryStageId } from "../../shared/factory";
import { buildFlowView, type FactoryTone } from "./model";

export type FactoryTheme = PluginHostProps["theme"] & {
  readonly fontSize?: { readonly base?: number; readonly sm?: number; readonly lg?: number };
};

export const factoryStyles = StyleSheet.create({
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  stack: { gap: 10 },
});

export function toneColor(theme: FactoryTheme, tone: FactoryTone) {
  const { colors } = theme;
  return {
    muted: colors.foregroundMuted,
    success: colors.statusSuccess,
    warning: colors.statusWarning,
    danger: colors.statusDanger,
    info: colors.accent,
  }[tone];
}

export function FactoryText({ theme, children, kind = "body", tone, lines, selectable }: {
  theme: FactoryTheme;
  children: ReactNode;
  kind?: "body" | "small" | "title";
  tone?: FactoryTone;
  lines?: number;
  selectable?: boolean;
}) {
  return (
    <Text selectable={selectable} numberOfLines={lines} style={{
      color: tone ? toneColor(theme, tone) : theme.colors.foreground,
      fontSize: kind === "title" ? theme.fontSize?.lg ?? 18 : kind === "small" ?
        theme.fontSize?.sm ?? 12 : theme.fontSize?.base ?? 14,
      fontWeight: kind === "title" ? "700" : "400",
      flexShrink: 1,
    }}>{children}</Text>
  );
}

export function FactoryCard({ theme, children, tone, compact }: {
  theme: FactoryTheme;
  children: ReactNode;
  tone?: FactoryTone;
  compact?: boolean;
}) {
  return (
    <View style={{
      backgroundColor: theme.colors.surface1,
      borderColor: tone ? toneColor(theme, tone) : theme.colors.border,
      borderWidth: 1, borderRadius: 12, padding: compact ? 12 : 16, gap: 10,
    }}>{children}</View>
  );
}

export function FactoryTag({ theme, label, tone, icon }: {
  theme: FactoryTheme;
  label: string;
  tone: FactoryTone;
  icon?: string;
}) {
  const color = toneColor(theme, tone);
  return (
    <View style={{
      alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 5,
      backgroundColor: theme.colors.surface2, borderRadius: 14,
      paddingVertical: 4, paddingHorizontal: 8, maxWidth: "100%",
    }}>
      {icon && <Icon name={icon} size={13} color={color} />}
      <Text style={{ color, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "600", flexShrink: 1 }}>{label}</Text>
    </View>
  );
}

export function FactoryButton({ theme, label, onPress, icon, variant, disabled, selected }: {
  theme: FactoryTheme;
  label: string;
  onPress(): void;
  icon?: string;
  variant?: "primary" | "danger";
  disabled?: boolean;
  selected?: boolean;
}) {
  const { colors } = theme;
  const color = variant === "primary" ? colors.accentForeground :
    variant === "danger" ? colors.statusDanger : colors.foreground;
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ disabled, selected }} disabled={disabled}
      onPress={onPress} style={({ pressed }) => ({
        flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6,
        minHeight: 40, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, borderWidth: 1,
        borderColor: variant === "primary" || selected ? colors.accent :
          variant === "danger" ? colors.statusDanger : colors.border,
        backgroundColor: variant === "primary" ? colors.accent : selected ? colors.surface2 : colors.surface0,
        opacity: disabled ? 0.45 : pressed ? 0.75 : 1,
      })}>
      {icon && <Icon name={icon} size={15} color={color} />}
      <Text style={{ color, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600", flexShrink: 1 }}>{label}</Text>
    </Pressable>
  );
}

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
  const flow = buildFlowView(run);
  const tileWidth = layout.compact ? 116 : 140;

  return (
    <FactoryCard theme={theme} compact={layout.compact}>
      <FactoryText theme={theme} kind="title">施工流程</FactoryText>
      <ScrollView horizontal contentContainerStyle={{ alignItems: "stretch", paddingBottom: 8 }}>
        {flow.nodes.map((item, index) => {
          const connector = flow.connections[index];
          return (
            <View key={item.id} style={{ flexDirection: "row", alignItems: "stretch" }}>
              <StageTile theme={theme} item={item} index={index} width={tileWidth}
                selected={item.id === selected} onSelect={() => onSelect(item.id)} />
              {connector && <View style={{ justifyContent: "center", paddingHorizontal: 3 }}>
                <Icon name="ArrowRight" size={16} color={toneColor(theme, connector.tone)} />
              </View>}
            </View>
          );
        })}
      </ScrollView>
      <View style={factoryStyles.stack}>
        <View style={factoryStyles.row}>
          <FactoryTag theme={theme} label={`返工轮次 ${flow.rework.round}`}
            icon="RotateCcw" tone={run.reworkCount ? "warning" : "muted"} />
          {flow.rework.loops.map(loop => (
            <FactoryTag key={loop.from} theme={theme}
              label={`${FACTORY_STAGE_META[loop.from].title} ↺ ${FACTORY_STAGE_META[loop.via].title} → ${FACTORY_STAGE_META[loop.to].title}`}
              tone={loop.active ? "warning" : loop.used ? "info" : "muted"} />
          ))}
        </View>
        <StageTile theme={theme} item={flow.rework}
          selected={selected === "rework"} onSelect={() => onSelect("rework")} />
        {flow.rework.summary && <FactoryText theme={theme} tone="warning">最近驳回 · {flow.rework.summary}</FactoryText>}
      </View>
    </FactoryCard>
  );
}
