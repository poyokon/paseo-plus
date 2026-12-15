import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { IMPERIAL_COPY } from "./model";
import {
  type OverviewCounts,
  type OverviewDensity,
  type OverviewFilterState,
  type OverviewGroupBy,
  type OverviewSortBy,
  type OverviewStatusFilter,
  type OverviewWorkspaceScope,
} from "./overview-model";
import { FactoryCard, factoryStyles, FactoryText, type FactoryTheme } from "./ui";

const groupOptions: readonly (readonly [OverviewGroupBy, string])[] = [
  ["status", "按状态"], ["project", "按项目"], ["none", "不分组"],
];
const sortOptions: readonly (readonly [OverviewSortBy, string])[] = [
  ["updated", "最近更新"], ["created", "创建时间"], ["status", "待处理优先"],
];
const workspaceOptions: readonly (readonly [OverviewWorkspaceScope, string])[] = [
  ["all", "全部"], ["live", "活跃"], ["archived", "已归档"],
];
const densityOptions: readonly (readonly [OverviewDensity, string])[] = [
  ["compact", "紧凑"], ["comfortable", "卡片"],
];

function ToolbarChip({ theme, label, onPress, selected, disabled, danger, count, attention = 0, accessibilityLabel }: {
  theme: FactoryTheme;
  label: string;
  onPress(): void;
  selected?: boolean;
  disabled?: boolean;
  danger?: boolean;
  count?: number;
  attention?: number;
  accessibilityLabel?: string;
}) {
  const { colors } = theme;
  const color = danger ? colors.statusDanger : colors.foreground;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected, disabled }} disabled={disabled} onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row", alignItems: "center", gap: 5, maxWidth: "100%",
        minHeight: 30, paddingHorizontal: 10, paddingVertical: 4, borderRadius: 7, borderWidth: 1,
        borderColor: selected ? colors.accent : danger ? colors.statusDanger : colors.border,
        backgroundColor: selected ? colors.surface2 : colors.surface0,
        opacity: disabled ? 0.45 : pressed ? 0.75 : 1,
      })}>
      {attention > 0 && <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: colors.statusWarning }} />}
      <Text numberOfLines={1} style={{ color, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "600", flexShrink: 1 }}>
        {label}
      </Text>
      {count !== undefined && (
        <Text style={{ color: colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, fontVariant: ["tabular-nums"] }}>
          {count}
        </Text>
      )}
    </Pressable>
  );
}

function ToolbarOptions<T extends string>({ theme, label, options, value, onSelect }: {
  theme: FactoryTheme;
  label: string;
  options: readonly (readonly [T, string, number?, number?])[];
  value: T;
  onSelect(value: T): void;
}) {
  return (
    <View style={[factoryStyles.row, { gap: 4, maxWidth: "100%" }]}>
      <FactoryText theme={theme} kind="small" tone="muted">{label}</FactoryText>
      {options.map(([option, title, count, attention]) => (
        <ToolbarChip key={option} theme={theme} label={title} count={count} attention={attention}
          accessibilityLabel={count !== undefined ? `${label}：${title} ${count} 份` : `${label}：${title}`}
          selected={option === value} onPress={() => onSelect(option)} />
      ))}
    </View>
  );
}

export function FactoryOverviewToolbar({
  theme, layout, counts, filter, deletableFilteredCount,
  managing, selectedCount, deleting, readOnly,
  onChangeFilter, onToggleManaging, onSelectAllDeletable,
  onClearSelection, onDeleteSelected,
}: {
  theme: FactoryTheme;
  layout: PluginHostProps["layout"];
  counts: OverviewCounts;
  filter: OverviewFilterState;
  deletableFilteredCount: number;
  managing: boolean;
  selectedCount: number;
  deleting: boolean;
  readOnly: boolean;
  onChangeFilter(patch: Partial<OverviewFilterState>): void;
  onToggleManaging(): void;
  onSelectAllDeletable(): void;
  onClearSelection(): void;
  onDeleteSelected(): void;
}) {
  const [confirmingDelete, setConfirmingDelete] = useState<boolean>(false);
  const { colors } = theme;
  const { compact } = layout;
  const deleteDisabled = readOnly || deleting || selectedCount === 0;
  const statusOptions: readonly (readonly [OverviewStatusFilter, string, number, number])[] = [
    ["all", "全部", counts.total, 0],
    ["attention", IMPERIAL_COPY.pending, counts.attention, counts.attention],
    ["active", IMPERIAL_COPY.running, counts.active, 0],
    ["completed", IMPERIAL_COPY.done, counts.completed, 0],
    ["canceled", "已终止", counts.canceled, 0],
  ];

  if (confirmingDelete && (!managing || deleteDisabled)) setConfirmingDelete(false);

  function dismissConfirmation(action: () => void) {
    setConfirmingDelete(false);
    action();
  }

  function changeFilter(patch: Partial<OverviewFilterState>) {
    dismissConfirmation(() => onChangeFilter(patch));
  }

  return (
    <FactoryCard theme={theme} compact={compact}>
      <View style={[factoryStyles.row, { gap: 6 }]}>
        <View style={{
          flexDirection: "row", alignItems: "center", flexBasis: compact ? "100%" : 300, flexGrow: 1,
          maxWidth: "100%", minHeight: 34, gap: 6, paddingHorizontal: 9, borderWidth: 1, borderRadius: 7,
          borderColor: colors.border, backgroundColor: colors.surface0,
        }}>
          <Icon name="Search" size={15} color={colors.foregroundMuted} />
          <TextInput accessibilityLabel="搜索工厂记录" value={filter.query}
            onChangeText={query => changeFilter({ query })}
            placeholder="搜索标题、项目、工作区、PR、Issue 或编号…" placeholderTextColor={colors.foregroundMuted}
            autoCapitalize="none" autoCorrect={false} returnKeyType="search"
            style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: theme.fontSize?.sm ?? 12, paddingVertical: 6 }} />
          {filter.query.length > 0 && (
            <Pressable accessibilityRole="button" accessibilityLabel="清空搜索" hitSlop={4}
              onPress={() => changeFilter({ query: "" })} style={({ pressed }) => ({
                width: 24, height: 24, borderRadius: 6, alignItems: "center", justifyContent: "center",
                backgroundColor: pressed ? colors.surface2 : colors.surface0,
              })}>
              <Icon name="X" size={14} color={colors.foregroundMuted} />
            </Pressable>
          )}
        </View>
        {(managing || (counts.deletable > 0 && !readOnly)) && <ToolbarChip theme={theme} label={managing ? "退出清理" : "批量清理"}
          selected={managing} disabled={deleting} onPress={() => dismissConfirmation(onToggleManaging)} />}
      </View>

      <ToolbarOptions theme={theme} label="状态" options={statusOptions} value={filter.status}
        onSelect={status => changeFilter({ status: filter.status === status ? "all" : status })} />

      {(counts.projects.length > 1 || filter.project !== null) && (
        <View style={[factoryStyles.row, { gap: 4 }]}>
          <ToolbarChip theme={theme} label="全部项目" selected={filter.project === null}
            onPress={() => changeFilter({ project: null })} />
          {counts.projects.map(({ name, count, attention }) => (
            <ToolbarChip key={name} theme={theme} label={name} count={count} attention={attention}
              accessibilityLabel={`${name} ${count} 份${attention > 0 ? `，${attention} 份${IMPERIAL_COPY.pending}` : ""}`}
              selected={filter.project === name} onPress={() => changeFilter({ project: name })} />
          ))}
        </View>
      )}

      <View style={[factoryStyles.row, { columnGap: 12, rowGap: 6 }]}>
        <ToolbarOptions theme={theme} label="分组" options={groupOptions} value={filter.groupBy}
          onSelect={groupBy => changeFilter({ groupBy })} />
        <ToolbarOptions theme={theme} label="排序" options={sortOptions} value={filter.sortBy}
          onSelect={sortBy => changeFilter({ sortBy })} />
        <ToolbarOptions theme={theme} label="工作区" options={workspaceOptions} value={filter.workspaceScope}
          onSelect={workspaceScope => changeFilter({ workspaceScope })} />
        <ToolbarOptions theme={theme} label="密度" options={densityOptions} value={filter.density}
          onSelect={density => changeFilter({ density })} />
      </View>

      {managing && (
        <View style={{ gap: 6, paddingTop: 8, borderTopWidth: 1, borderColor: colors.border }}>
          <View style={[factoryStyles.row, { gap: 6 }]}>
            <FactoryText theme={theme} kind="small">已选 {selectedCount} 份终态记录</FactoryText>
            <ToolbarChip theme={theme} label={`全选当前可清理（${deletableFilteredCount}）`}
              disabled={readOnly || deleting || deletableFilteredCount === 0}
              onPress={() => dismissConfirmation(onSelectAllDeletable)} />
            <ToolbarChip theme={theme} label="清空选择" disabled={deleting || selectedCount === 0}
              onPress={() => dismissConfirmation(onClearSelection)} />
            <ToolbarChip theme={theme} label={deleting ? "正在删除…" : "删除已选"} danger disabled={deleteDisabled}
              onPress={() => setConfirmingDelete(true)} />
          </View>
          {confirmingDelete && !deleteDisabled && (
            <View style={[factoryStyles.row, {
              gap: 6, padding: 8, borderRadius: 7, borderWidth: 1,
              borderColor: colors.statusDanger, backgroundColor: colors.surface2,
            }]}>
              <Icon name="AlertTriangle" size={14} color={colors.statusDanger} />
              <FactoryText theme={theme} kind="small" tone="danger">
                确认永久删除这 {selectedCount} 份已结束记录？此操作不可撤销。
              </FactoryText>
              <ToolbarChip theme={theme} label="确认删除" danger onPress={() => dismissConfirmation(onDeleteSelected)} />
              <ToolbarChip theme={theme} label="取消" onPress={() => setConfirmingDelete(false)} />
            </View>
          )}
        </View>
      )}
    </FactoryCard>
  );
}
