import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Button, ConfirmBar, SearchField } from "../ui/primitives";
import { useState } from "react";
import { View } from "react-native";
import { FACTORY_COPY } from "./model";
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
  return <Button theme={theme} size="sm" variant={danger ? "danger" : "ghost"}
    accessibilityLabel={accessibilityLabel} label={count === undefined ? label : `${label}  ${count}`}
    tone={attention ? "warning" : undefined} disabled={disabled} selected={selected} onPress={onPress} />;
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
          accessibilityLabel={count !== undefined ? `${label}：${title} ${count} 项` : `${label}：${title}`}
          selected={option === value} onPress={() => onSelect(option)} />
      ))}
    </View>
  );
}

export function FactoryOverviewToolbar({
  theme, layout, counts, filter, deletableFilteredCount,
  managing, selectedCount, selectionKey, deleting, readOnly,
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
  selectionKey: string | null;
  deleting: boolean;
  readOnly: boolean;
  onChangeFilter(patch: Partial<OverviewFilterState>): void;
  onToggleManaging(): void;
  onSelectAllDeletable(): void;
  onClearSelection(): void;
  onDeleteSelected(key: string): void;
}) {
  const [confirmingDelete, setConfirmingDelete] = useState<string | null>(null);
  const { colors } = theme;
  const { compact } = layout;
  const deleteDisabled = readOnly || deleting || !selectionKey;
  const statusOptions: readonly (readonly [OverviewStatusFilter, string, number, number])[] = [
    ["all", "全部", counts.total, 0],
    ["attention", FACTORY_COPY.pending, counts.attention, counts.attention],
    ["active", FACTORY_COPY.running, counts.active, 0],
    ["completed", FACTORY_COPY.done, counts.completed, 0],
    ["canceled", "已终止", counts.canceled, 0],
  ];

  if (confirmingDelete && (!managing || deleteDisabled || selectionKey !== confirmingDelete)) setConfirmingDelete(null);

  function dismissConfirmation(action: () => void) {
    setConfirmingDelete(null);
    action();
  }

  function changeFilter(patch: Partial<OverviewFilterState>) {
    dismissConfirmation(() => onChangeFilter(patch));
  }

  return (
    <FactoryCard theme={theme} compact={compact}>
      <View style={[factoryStyles.row, { gap: 6 }]}>
        <View style={{ flexBasis: compact ? "100%" : 300, flexGrow: 1, maxWidth: "100%" }}>
          <SearchField theme={theme} accessibilityLabel="搜索工厂记录" value={filter.query}
            onChangeText={query => changeFilter({ query })} placeholder="搜索任务、项目、PR 或 Issue" />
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
              accessibilityLabel={`${name} ${count} 项${attention > 0 ? `，${attention} 项${FACTORY_COPY.pending}` : ""}`}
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
            <FactoryText theme={theme} kind="small">已选 {selectedCount} 条已结束记录</FactoryText>
            <ToolbarChip theme={theme} label={`全选当前可清理（${deletableFilteredCount}）`}
              disabled={readOnly || deleting || deletableFilteredCount === 0}
              onPress={() => dismissConfirmation(onSelectAllDeletable)} />
            <ToolbarChip theme={theme} label="清空选择" disabled={deleting || selectedCount === 0}
              onPress={() => dismissConfirmation(onClearSelection)} />
            <ToolbarChip theme={theme} label={deleting ? "正在删除…" : "删除已选"} danger disabled={deleteDisabled}
              onPress={() => setConfirmingDelete(selectionKey)} />
          </View>
          {confirmingDelete && selectionKey === confirmingDelete && !deleteDisabled && (
            <ConfirmBar theme={theme} label="确认删除" message={`永久删除选中的 ${selectedCount} 条已结束记录？此操作不可撤销。`}
              onConfirm={() => dismissConfirmation(() => onDeleteSelected(confirmingDelete))}
              onCancel={() => setConfirmingDelete(null)} />
          )}
        </View>
      )}
    </FactoryCard>
  );
}
