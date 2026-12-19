import type { PluginHostSummary, PluginSidebarViewProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import type { SidebarGroupingMode } from "../../shared/sidebar-view";
import { Button, SearchField, SegmentedControl } from "../ui/primitives";
import { hostStatusColor, sidebarStyles } from "./styles";

export interface SidebarFilterPanelProps {
  readonly theme: PluginSidebarViewProps["theme"];
  readonly query: string;
  readonly onChangeQuery: (value: string) => void;
  readonly optionsExpanded: boolean;
  readonly onToggleOptions: () => void;
  readonly hiddenUnreadCount: number;
  readonly hasNonDefaultOptions: boolean;
  readonly groupingMode: SidebarGroupingMode;
  readonly onChangeGroupingMode: (mode: SidebarGroupingMode) => void;
  readonly hideEmptyProjects: boolean;
  readonly onToggleHideEmptyProjects: () => void;
  readonly pendingSectionCollapsed: boolean;
  readonly onTogglePendingSection: () => void;
  readonly showDiffStat: boolean;
  readonly onToggleShowDiffStat: () => void;
  readonly hideBotThreads: boolean;
  readonly onToggleHideBotThreads: () => void;
  readonly showCollapseAllGroups: boolean;
  readonly allVisibleGroupsCollapsed: boolean;
  readonly onToggleAllGroups: () => void;
  readonly showHostPicker: boolean;
  readonly hosts: readonly PluginHostSummary[];
  readonly selectedHostId: string | null;
  readonly onSelectHostId: (hostId: string | null) => void;
}

export function SidebarFilterPanel({
  theme,
  query,
  onChangeQuery,
  optionsExpanded,
  onToggleOptions,
  hiddenUnreadCount,
  hasNonDefaultOptions,
  groupingMode,
  onChangeGroupingMode,
  hideEmptyProjects,
  onToggleHideEmptyProjects,
  pendingSectionCollapsed,
  onTogglePendingSection,
  showDiffStat,
  onToggleShowDiffStat,
  hideBotThreads,
  onToggleHideBotThreads,
  showCollapseAllGroups,
  allVisibleGroupsCollapsed,
  onToggleAllGroups,
  showHostPicker,
  hosts,
  selectedHostId,
  onSelectHostId,
}: SidebarFilterPanelProps) {
  const { colors } = theme;

  return (
    <View style={[sidebarStyles.headerContainer, { borderBottomColor: colors.border }]}>
      <View style={sidebarStyles.searchRow}>
        <View style={sidebarStyles.searchFieldWrap}>
          <SearchField
            theme={theme}
            value={query}
            onChangeText={onChangeQuery}
            placeholder="搜索工作区、项目、分支"
            accessibilityLabel="搜索工作区、项目或分支"
          />
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            hiddenUnreadCount > 0
              ? `${optionsExpanded ? "收起视图选项" : "展开视图选项"}，另有 ${hiddenUnreadCount} 个被筛选隐藏的未读工作区`
              : optionsExpanded
                ? "收起视图选项"
                : "展开视图选项"
          }
          onPress={onToggleOptions}
          style={({ pressed }) => [
            sidebarStyles.optionsToggleButton,
            {
              borderColor:
                hiddenUnreadCount > 0 && !optionsExpanded
                  ? colors.statusWarning
                  : optionsExpanded || hasNonDefaultOptions
                    ? colors.accent
                    : colors.border,
              backgroundColor: pressed || optionsExpanded ? colors.surface2 : colors.surface1,
            },
          ]}
        >
          <Icon
            name="SlidersHorizontal"
            size={15}
            color={
              hiddenUnreadCount > 0 && !optionsExpanded
                ? colors.statusWarning
                : optionsExpanded || hasNonDefaultOptions
                  ? colors.accent
                  : colors.foregroundMuted
            }
          />
          {hiddenUnreadCount > 0 && !optionsExpanded ? (
            <View
              style={[
                sidebarStyles.hiddenUnreadBadge,
                {
                  backgroundColor: colors.surface2,
                  borderColor: colors.statusWarning,
                },
              ]}
            >
              <Text style={[sidebarStyles.hiddenUnreadBadgeText, { color: colors.statusWarning }]}>
                {hiddenUnreadCount > 99 ? "99+" : String(hiddenUnreadCount)}
              </Text>
            </View>
          ) : hasNonDefaultOptions && !optionsExpanded ? (
            <View
              style={[
                sidebarStyles.optionsActiveDot,
                { backgroundColor: colors.accent },
              ]}
            />
          ) : null}
        </Pressable>
      </View>

      {optionsExpanded ? (
        <View style={sidebarStyles.optionsPanel}>
          {hiddenUnreadCount > 0 ? (
            <View
              style={[
                sidebarStyles.hiddenUnreadBanner,
                {
                  borderColor: colors.statusWarning,
                  backgroundColor: colors.surface1,
                },
              ]}
            >
              <Icon name="BellDot" size={12} color={colors.statusWarning} />
              <Text style={[sidebarStyles.hiddenUnreadBannerText, { color: colors.statusWarning }]}>
                当前筛选隐藏了 {hiddenUnreadCount} 个未读工作区
              </Text>
              {selectedHostId !== null ? (
                <Button
                  theme={theme}
                  size="sm"
                  variant="ghost"
                  label="全部主机"
                  onPress={() => onSelectHostId(null)}
                />
              ) : null}
            </View>
          ) : null}

          <SegmentedControl
            theme={theme}
            value={groupingMode}
            onChange={onChangeGroupingMode}
            options={[
              ["prefix", "按名称前缀"],
              ["path", "按目录路径"],
            ]}
          />

          <View style={sidebarStyles.optionsButtonRow}>
            <Button
              theme={theme}
              label="空闲项目"
              size="sm"
              selected={!hideEmptyProjects}
              icon={hideEmptyProjects ? "EyeOff" : "Eye"}
              onPress={onToggleHideEmptyProjects}
              accessibilityLabel={hideEmptyProjects ? "显示全部空闲项目" : "折叠隐藏空闲项目"}
            />
            <Button
              theme={theme}
              label="待处理"
              size="sm"
              selected={!pendingSectionCollapsed}
              icon={pendingSectionCollapsed ? "ChevronRight" : "ChevronDown"}
              onPress={onTogglePendingSection}
              accessibilityLabel={pendingSectionCollapsed ? "展开待处理" : "折叠待处理"}
            />
            <Button
              theme={theme}
              label="变更行数"
              size="sm"
              selected={showDiffStat}
              icon="Diff"
              onPress={onToggleShowDiffStat}
              accessibilityLabel={showDiffStat ? "隐藏 Git 变更行数" : "显示 Git 变更行数"}
            />
            <Button
              theme={theme}
              label="隐藏 Bot 项目树"
              size="sm"
              selected={hideBotThreads}
              icon={hideBotThreads ? "EyeOff" : "Bot"}
              onPress={onToggleHideBotThreads}
              accessibilityLabel={hideBotThreads ? "在项目树中显示 Bot 项目" : "在项目树中隐藏 Bot 项目"}
            />
            {showCollapseAllGroups ? (
              <Button
                theme={theme}
                variant="ghost"
                size="sm"
                onPress={onToggleAllGroups}
                label={allVisibleGroupsCollapsed ? "全部展开" : "全部折叠"}
              />
            ) : null}
          </View>

          {showHostPicker ? (
            <View style={sidebarStyles.hostPickerRow}>
              <Button
                theme={theme}
                size="sm"
                variant="ghost"
                label="全部主机"
                selected={selectedHostId === null}
                onPress={() => onSelectHostId(null)}
              />
              {hosts.map((host) => {
                const selected = selectedHostId === host.serverId;
                const statusDotColor = hostStatusColor(host.status, colors);
                return (
                  <Pressable
                    key={host.serverId}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    accessibilityLabel={`仅看主机 ${host.label}`}
                    onPress={() => onSelectHostId(selected ? null : host.serverId)}
                    style={[
                      sidebarStyles.hostPill,
                      {
                        backgroundColor: selected ? colors.surface2 : colors.surface1,
                        borderWidth: selected ? 1 : 0,
                        borderColor: selected ? colors.accent : colors.border,
                      },
                    ]}
                  >
                    <View
                      style={[
                        sidebarStyles.hostStatusDot,
                        { backgroundColor: statusDotColor },
                      ]}
                    />
                    <Text
                      numberOfLines={1}
                      style={[
                        sidebarStyles.hostPillLabel,
                        {
                          color: selected ? colors.foreground : colors.foregroundMuted,
                          fontWeight: selected ? "600" : "400",
                        },
                      ]}
                    >
                      {host.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
