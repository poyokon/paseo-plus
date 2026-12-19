import { font } from "../ui/tokens";
import { Fragment, memo, useState, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type ViewStyle } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { formatRate, formatTokens, niceCeiling, withAlpha } from "./format";
import { createLiveSpeedPalette } from "./palette";

export function DeltaChip({
  theme, current, previous, invert = false,
}: {
  theme: PluginTheme;
  current: number | null;
  previous: number | null;
  invert?: boolean;
}) {
  const comparable = current !== null && previous !== null;
  const change = comparable ? current - previous : 0;
  const up = change > 0;
  const good = invert ? !up : up;
  const palette = createLiveSpeedPalette(theme);
  const color = change === 0
    ? theme.colors.foregroundMuted
    : good ? palette.positive : palette.danger;

  let label = "无环比";
  if (comparable) {
    if (change === 0) label = "持平";
    else if (previous === 0) label = "新增";
    else {
      const percent = Math.abs(change / previous) * 100;
      label = percent < 0.1 ? "<0.1%" : `${formatRate(percent)}%`;
    }
  }

  return (
    <View
      accessible
      accessibilityLabel={`环比${change === 0 ? "" : up ? "上升" : "下降"} ${label}`}
      style={[styles.chip, { backgroundColor: withAlpha(color, palette.dark ? 0.14 : 0.08) }]}
    >
      {change !== 0 && <Icon name={up ? "ArrowUp" : "ArrowDown"} size={11} color={color} />}
      <Text style={[styles.delta, { color }]}>{label}</Text>
    </View>
  );
}

export const Sparkline = memo(function Sparkline({
  values, color, muted, height = 24,
}: {
  values: readonly (number | null)[];
  color: string;
  muted: string;
  height?: number;
}) {
  const recent = values.slice(-14);
  const peak = Math.max(0, ...recent.map((value) => value ?? 0));
  return (
    <View
      accessibilityElementsHidden={true}
      importantForAccessibility="no-hide-descendants"
      style={[styles.sparkline, styles.defaultSparkline, { height }]}
    >
      {recent.map((value, index) => {
        const last = index === recent.length - 1;
        const positive = value !== null && value > 0;
        const scaled = positive ? height * value / peak : 0;
        return (
          <View key={index} style={{
            flex: 1,
            height: positive ? Math.max(2, scaled) : value === null ? 0 : 2,
            borderRadius: 2,
            backgroundColor: positive || last ? color : muted,
            opacity: last ? 1 : 0.5,
          }} />
        );
      })}
    </View>
  );
});

type Slice = { value: number; color: string };
type RingFrame = { size: number; stroke: number; track: string; children?: ReactNode };

function Arc({
  size, stroke, color, start, sweep,
}: {
  size: number;
  stroke: number;
  color: string;
  start: number;
  sweep: number;
}) {
  const half = size / 2;
  const square: ViewStyle = { position: "absolute", top: 0, width: size, height: size };
  const clip: ViewStyle = {
    position: "absolute", top: 0, left: half, width: half, height: size, overflow: "hidden",
  };
  return (
    <View style={[square, { left: 0, transform: [{ rotate: `${start}deg` }] }]}>
      <View style={clip}>
        <View style={[square, { left: -half, transform: [{ rotate: `${sweep - 180}deg` }] }]}>
          <View style={clip}>
            <View style={[square, {
              left: -half, borderRadius: half, borderWidth: stroke, borderColor: color,
            }]} />
          </View>
        </View>
      </View>
    </View>
  );
}

export function Donut({ size, stroke, track, children, segments, gap = 0 }: RingFrame & {
  segments: readonly Slice[];
  gap?: number;
}) {
  const slices = segments.filter(({ value }) => Number.isFinite(value) && value > 0);
  const total = slices.reduce((sum, { value }) => sum + value, 0);
  const arcs: Array<Slice & { start: number }> = [];
  let angle = 0;
  for (const slice of slices) {
    const sweep = 360 * slice.value / total;
    const inset = slices.length > 1 ? Math.min(Math.max(0, gap) / 2, sweep / 4) : 0;
    const visible = sweep - inset * 2;
    for (let offset = 0; offset < visible; offset += 180) {
      arcs.push({ color: slice.color, start: angle + inset + offset, value: Math.min(180, visible - offset) });
    }
    angle += sweep;
  }

  return (
    <View style={{ width: size, height: size }}>
      <View pointerEvents="none" style={[StyleSheet.absoluteFill, {
        borderRadius: size / 2, borderWidth: stroke, borderColor: track,
      }]} />
      <View pointerEvents="none" style={StyleSheet.absoluteFill}>
        {arcs.map(({ start, value, color }, index) => (
          <Arc key={index} size={size} stroke={stroke} start={start} sweep={value} color={color} />
        ))}
      </View>
      {children != null && <View style={[StyleSheet.absoluteFill, styles.center]}>{children}</View>}
    </View>
  );
}

export function Ring({ progress, color, gap = 0, ...frame }: RingFrame & {
  progress: number;
  color: string;
  gap?: number;
}) {
  const value = Number.isFinite(progress) ? Math.max(0, Math.min(1, progress)) : 0;
  return (
    <Donut {...frame} gap={gap} segments={[
      { value, color },
      { value: 1 - value, color: "transparent" },
    ]} />
  );
}

export function CompositionBar({ segments, track, height = 8 }: {
  segments: readonly (Slice & { key: string })[];
  track: string;
  height?: number;
}) {
  return (
    <View style={[styles.bar, { height, borderRadius: height / 2, backgroundColor: track }]}>
      {segments.filter(({ value }) => Number.isFinite(value) && value > 0).map(({ key, value, color }) => (
        <View key={key} style={{ flexGrow: value, flexBasis: 0, backgroundColor: color }} />
      ))}
    </View>
  );
}

export function InlineBar({ value, max, color, track, height = 5 }: {
  value: number;
  max: number;
  color: string;
  track: string;
  height?: number;
}) {
  const fraction = max > 0 && Number.isFinite(value) ? Math.min(1, Math.max(0, value / max)) : 0;
  return (
    <View style={[styles.bar, { height, borderRadius: height / 2, backgroundColor: track }]}>
      <View style={{ width: `${fraction * 100}%`, backgroundColor: color, borderRadius: height / 2 }} />
    </View>
  );
}

export type StackColumn = { label: string; parts: readonly number[]; detail?: string };
export type TrendPoint = { label: string; value: number | null; detail?: string };

type PlotProps = {
  theme: PluginTheme;
  height?: number;
  format?: (value: number) => string;
  highlight?: number;
};

type PlotColumn = {
  label: string;
  detail?: string;
  total: number | null;
  parts: readonly Slice[];
  stats?: readonly string[];
};

type PlotLine = { values: readonly (number | null)[]; color: string };

function Line({ x, y, column, values, color }: PlotLine & {
  x: number;
  y: (value: number) => number;
  column: number;
}) {
  return values.map((value, index) => {
    const previous = values[index - 1];
    if (value === null) return null;
    const top = y(value);
    const center = x + index * column + column / 2;
    if (previous == null) {
      return <View key={index} style={{
        position: "absolute", left: center - 2, top: top - 2,
        width: 4, height: 4, borderRadius: 2, backgroundColor: color,
      }} />;
    }
    const dy = top - y(previous);
    const length = Math.hypot(column, dy);
    return <View key={index} style={{
      position: "absolute", left: center - column / 2 - length / 2, top: top - dy / 2 - 1,
      width: length, height: 2, borderRadius: 1, backgroundColor: color,
      transform: [{ rotate: `${Math.atan2(dy, column)}rad` }],
    }} />;
  });
}

function ColumnPlot({
  theme, height = 144, format = formatTokens, highlight, columns, lines = [],
}: PlotProps & { columns: readonly PlotColumn[]; lines?: readonly PlotLine[] }) {
  const [width, setWidth] = useState(0);
  const [selection, setSelection] = useState<string>();
  const axisWidth = 60;
  const plotWidth = Math.max(0, width - axisWidth);
  const columnWidth = plotWidth / Math.max(1, columns.length);
  const scale = niceCeiling(Math.max(
    0,
    ...columns.map(({ total }) => total ?? 0),
    ...lines.flatMap(({ values }) => values.map((value) => value ?? 0)),
  ));
  const y = (value: number) => 9 + height * (1 - value / scale);
  const ticks = [0, scale / 2, scale];
  const labelEvery = Math.max(1, Math.ceil(42 / Math.max(1, columnWidth)));
  const activeIndex = columns.findIndex(({ detail, label }) => (detail ?? label) === selection);
  const active = columns[activeIndex];
  const adjacent = [columns[activeIndex - 1], columns[activeIndex + 1]];
  const muted = [styles.axis, { color: theme.colors.foregroundMuted }];
  const selectionColor = withAlpha(theme.colors.foreground, createLiveSpeedPalette(theme).dark ? 0.1 : 0.06);

  if (!columns.length) {
    return <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>暂无数据</Text>;
  }

  return (
    <View onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)} style={{ gap: 8 }}>
      <View style={{ height: height + 30 }}>
        {ticks.map((value) => (
          <View key={value} pointerEvents="none" style={{
            position: "absolute", left: axisWidth, right: 0, top: y(value),
            height: StyleSheet.hairlineWidth, backgroundColor: theme.colors.border,
          }} />
        ))}
        {ticks.map((value) => (
          <Text key={value} numberOfLines={1} style={[muted, {
            position: "absolute", left: 0, width: axisWidth - 6, top: y(value) - 7, textAlign: "right",
          }]}>{format(value)}</Text>
        ))}
        {plotWidth > 0 && columns.map((column, index) => {
          const key = column.detail ?? column.label;
          const selected = column === active;
          const left = axisWidth + index * columnWidth;
          const labelLeft = Math.max(axisWidth, Math.min(width - 42, left + columnWidth / 2 - 21));
          const showLabel = index === columns.length - 1
            || (index % labelEvery === 0 && columns.length - 1 - index >= labelEvery);
          return (
            <Fragment key={key}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`${key} · ${column.total === null ? "无数据" : format(column.total)}`}
                accessibilityState={{ selected }}
                onPress={() => setSelection(selected ? undefined : key)}
                style={({ pressed }) => ({
                  position: "absolute", left, top: 9, width: columnWidth, height,
                  justifyContent: "flex-end", alignItems: "center",
                  borderRadius: 3,
                  backgroundColor: selected || pressed || index === highlight ? selectionColor : "transparent",
                })}
              >
                <View pointerEvents="none" style={{
                  width: Math.min(24, columnWidth * 0.72), overflow: "hidden",
                  borderTopLeftRadius: 3, borderTopRightRadius: 3,
                }}>
                  {[...column.parts].reverse().map(({ value, color }, part) => value > 0 && (
                    <View key={part} style={{ height: value / scale * height, backgroundColor: color }} />
                  ))}
                </View>
              </Pressable>
              {showLabel && (
                <Text pointerEvents="none" numberOfLines={1} style={[muted, {
                  position: "absolute", left: labelLeft, width: 42, top: y(0) + 6, textAlign: "center",
                }]}>{column.label}</Text>
              )}
            </Fragment>
          );
        })}
        {plotWidth > 0 && (
          <View pointerEvents="none" style={StyleSheet.absoluteFill}>
            {lines.map((line, index) => (
              <Line key={index} {...line} x={axisWidth} y={y} column={columnWidth} />
            ))}
          </View>
        )}
      </View>
      {active && (
        <View accessibilityLiveRegion="polite" style={[styles.details, { backgroundColor: theme.colors.surface2 }]}>
          <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "700" }}>
            {active.detail ?? active.label} · {active.total === null ? "暂无数据" : format(active.total)}
          </Text>
          {!!active.stats?.length && (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {active.stats.join(" · ")}
            </Text>
          )}
          {columnWidth < 24 && (
            <View style={styles.detailNavigation}>
              {adjacent.map((column, index) => (
                <Pressable
                  key={index}
                  accessibilityRole="button"
                  accessibilityLabel={index === 0 ? "上一个数据点" : "下一个数据点"}
                  disabled={!column}
                  onPress={() => setSelection(column?.detail ?? column?.label)}
                  style={({ pressed }) => [styles.detailButton, {
                    backgroundColor: pressed ? selectionColor : theme.colors.surface1,
                    opacity: column ? 1 : 0.45,
                  }]}
                >
                  <Icon name={index === 0 ? "ChevronLeft" : "ChevronRight"} size={16} color={theme.colors.foreground} />
                </Pressable>
              ))}
            </View>
          )}
        </View>
      )}
    </View>
  );
}

export function StackedColumns({ columns, colors, names, format = formatTokens, ...plot }: PlotProps & {
  columns: readonly StackColumn[];
  colors: readonly string[];
  names?: readonly string[];
}) {
  return <ColumnPlot {...plot} format={format} columns={columns.map((column) => ({
    ...column,
    total: column.parts.reduce((sum, value) => sum + value, 0),
    parts: column.parts.map((value, index) => ({
      value, color: colors[index] ?? plot.theme.colors.foregroundMuted,
    })),
    stats: names?.map((name, index) => `${name} ${format(column.parts[index] ?? 0)}`),
  }))} />;
}

export function TrendChart({
  points, color, lineColor, format = formatTokens, mode = "bars", average = true, ...plot
}: PlotProps & {
  points: readonly TrendPoint[];
  color: string;
  lineColor?: string;
  mode?: "bars" | "line";
  average?: boolean;
}) {
  const values = points.map(({ value }) => value);
  const averages = average ? values.map((value, index) => {
    if (value === null) return null;
    const recent = values.slice(Math.max(0, index - 6), index + 1).filter((sample) => sample !== null);
    return recent.reduce((sum, sample) => sum + sample, 0) / recent.length;
  }) : [];
  const lines: PlotLine[] = [];
  if (mode === "line") lines.push({ values, color });
  if (average) lines.push({ values: averages, color: lineColor ?? plot.theme.colors.foregroundMuted });

  return <ColumnPlot {...plot} format={format} lines={lines} columns={points.map((point, index) => ({
    ...point,
    total: point.value,
    parts: mode === "bars" && point.value !== null ? [{ value: point.value, color }] : [],
    stats: averages[index] == null ? [] : [`7 日均线 ${format(averages[index])}`],
  }))} />;
}

const styles = StyleSheet.create({
  sparkline: { flexDirection: "row", alignItems: "flex-end" },
  defaultSparkline: { gap: 2 },
  chip: { flexDirection: "row", alignItems: "center", alignSelf: "flex-start", gap: 2, paddingHorizontal: 6, paddingVertical: 2, borderRadius: 999 },
  delta: { fontSize: font.small, fontWeight: "700", fontVariant: ["tabular-nums"] },
  center: { alignItems: "center", justifyContent: "center" },
  bar: { flexDirection: "row", overflow: "hidden" },
  axis: { fontSize: font.small, fontVariant: ["tabular-nums"] },
  detailNavigation: { flexDirection: "row", gap: 8, paddingTop: 4 },
  detailButton: {
    alignItems: "center", justifyContent: "center", borderRadius: 8,
    width: Platform.OS === "android" ? 48 : 44, height: Platform.OS === "android" ? 48 : 44,
  },
  details: { borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8, gap: 4 },
});
