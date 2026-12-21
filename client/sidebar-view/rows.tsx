import { GeneratedAvatar } from "../bots/generated-avatar";
import type { SidebarPendingSignal } from "../../shared/sidebar-pending";
import type { WorkspaceIndicator } from "@getpaseo/plugin";
import {
  useProject,
  useWorkspace,
  type PluginSidebarViewProps,
  type ProjectRef,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { SidebarGroupingMode } from "../../shared/sidebar-view";
import { alphaHex, font, isDarkSurface, radius, space, statusInfoColor, stroke, readableTextColor } from "../ui/tokens";
import {
  formatWorkspaceDiffStat,
  formatWorkspaceRowLabels,
  pendingLabel,
  parseProjectGroup,
  resolveEffectiveWorkspaceIndicator,
  resolveEffectiveWorkspaceIndicatorLabel,
  type WorkspaceDiffStatDisplay,
} from "./model";

export const SIDEBAR_MAX_INDENT_DEPTH = 4;
export const SIDEBAR_DEPTH_STEP = 10;

export function getGroupRowLeftPadding(depth: number): number {
  const clampedDepth = Math.min(SIDEBAR_MAX_INDENT_DEPTH, Math.max(0, depth));
  return 8 + clampedDepth * SIDEBAR_DEPTH_STEP;
}

export function getProjectHeaderMarginLeft(depth: number): number {
  const clampedDepth = Math.min(SIDEBAR_MAX_INDENT_DEPTH, Math.max(0, depth));
  return 6 + clampedDepth * SIDEBAR_DEPTH_STEP;
}

const PROJECT_HEADER_INNER_PADDING_LEFT = 7;
const PROJECT_CHEVRON_HALF_WIDTH = 6;

export function getProjectWorkspaceRailLeft(depth: number): number {
  return getProjectHeaderMarginLeft(depth) + PROJECT_HEADER_INNER_PADDING_LEFT + PROJECT_CHEVRON_HALF_WIDTH;
}

export function indicatorColor(
  indicator: WorkspaceIndicator | null,
  colors: PluginSidebarViewProps["theme"]["colors"],
): string {
  switch (indicator) {
    case "failed":
      return colors.statusDanger;
    case "needs_input":
    case "attention":
      return colors.statusWarning;
    case "running":
      return statusInfoColor(colors.surface0);
    case "done":
      return colors.statusSuccess;
    default:
      return colors.foregroundMuted;
  }
}

export function IndicatorDot({
  indicator,
  colors,
  size = 8,
}: {
  indicator: WorkspaceIndicator | null;
  colors: PluginSidebarViewProps["theme"]["colors"];
  size?: number;
}) {
  if (!indicator) {
    return null;
  }
  const isDone = indicator === "done";
  const color = indicatorColor(indicator, colors);
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: isDone ? "transparent" : color,
        borderWidth: isDone ? 1.5 : 0,
        borderColor: isDone ? colors.foregroundMuted : undefined,
        opacity: isDone ? 0.55 : 1,
        flexShrink: 0,
      }}
    />
  );
}

function DiffStatBadge({
  diffStat,
  colors,
}: {
  diffStat: WorkspaceDiffStatDisplay;
  colors: PluginSidebarViewProps["theme"]["colors"];
}) {
  return (
    <View
      accessible
      accessibilityLabel={diffStat.accessibilityLabel}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.xs,
        flexShrink: 0,
      }}
    >
      {diffStat.additionsLabel ? (
        <Text
          numberOfLines={1}
          style={{
            color: colors.statusSuccess,
            fontSize: font.small,
            fontWeight: "600",
            lineHeight: 16,
            fontVariant: ["tabular-nums"],
          }}
        >
          {diffStat.additionsLabel}
        </Text>
      ) : null}
      {diffStat.deletionsLabel ? (
        <Text
          numberOfLines={1}
          style={{
            color: colors.statusDanger,
            fontSize: font.small,
            fontWeight: "600",
            lineHeight: 16,
            fontVariant: ["tabular-nums"],
          }}
        >
          {diffStat.deletionsLabel}
        </Text>
      ) : null}
    </View>
  );
}

export const GroupHeaderRow = memo(function GroupHeaderRow({
  title,
  subtitle,
  depth = 0,
  workspaceCount,
  projectCount,
  collapsed,
  indicator,
  containsActive,
  groupingMode,
  theme,
  compact,
  onToggle,
}: {
  title: string;
  subtitle: string | null;
  depth?: number;
  workspaceCount: number;
  projectCount: number;
  collapsed: boolean;
  indicator: WorkspaceIndicator | null;
  containsActive: boolean;
  groupingMode: SidebarGroupingMode;
  theme: PluginSidebarViewProps["theme"];
  compact: boolean;
  onToggle: () => void;
}) {
  const { colors } = theme;
  const leftPadding = getGroupRowLeftPadding(depth);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${collapsed ? "展开" : "折叠"}目录 ${title}，共 ${workspaceCount} 个工作区`}
      onPress={onToggle}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        minHeight: compact ? 38 : depth > 0 ? 30 : 32,
        paddingLeft: leftPadding,
        paddingRight: 10,
        paddingVertical: compact ? space.sm : 6,
        marginTop: depth === 0 ? 6 : 2,
        gap: space.sm,
        borderRadius: radius.medium,
        marginHorizontal: 4,
        backgroundColor: pressed
          ? colors.surface2
          : collapsed && containsActive
            ? colors.surface1
            : "transparent",
      })}
    >
      <Icon
        name={collapsed ? "ChevronRight" : "ChevronDown"}
        size={depth > 0 ? 13 : 14}
        color={colors.foregroundMuted}
      />
      <Icon
        name={
          groupingMode === "path"
            ? "FolderTree"
            : collapsed
              ? "Folder"
              : "FolderOpen"
        }
        size={depth > 0 ? 13 : 14}
        color={collapsed && containsActive ? colors.accent : colors.foregroundMuted}
      />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text
          numberOfLines={1}
          style={{
            color: colors.foreground,
            fontSize: font.body,
            fontWeight: depth === 0 ? "600" : "500",
            lineHeight: 18,
          }}
        >
          {title}
        </Text>
        {subtitle ? (
          <Text
            numberOfLines={1}
            style={{
              color: colors.foregroundMuted,
              fontSize: font.small,
              lineHeight: 14,
            }}
          >
            {subtitle}
          </Text>
        ) : null}
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexShrink: 0 }}>
        {collapsed && indicator ? (
          <IndicatorDot indicator={indicator} colors={colors} size={7} />
        ) : null}
        <View
          style={{
            minWidth: 20,
            paddingHorizontal: 6,
            height: 18,
            borderRadius: radius.medium,
            backgroundColor: colors.surface1,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Text
            style={{
              color: colors.foregroundMuted,
              fontSize: font.small,
              fontWeight: "600",
              fontVariant: ["tabular-nums"],
            }}
          >
            {workspaceCount > 0 ? String(workspaceCount) : `${projectCount} 项目`}
          </Text>
        </View>
      </View>
    </Pressable>
  );
});

export const ProjectHeaderRow = memo(function ProjectHeaderRow({
  reference,
  displayNameOverride,
  groupingMode,
  workspaceCount,
  pinnedCount,
  isEmpty,
  collapsed,
  indicator,
  containsActive,
  hostLabel,
  depth = 1,
  navigation,
  theme,
  compact,
  onToggle,
}: {
  reference: ProjectRef;
  displayNameOverride?: string;
  groupingMode: SidebarGroupingMode;
  workspaceCount: number;
  pinnedCount: number;
  isEmpty: boolean;
  collapsed: boolean;
  indicator: WorkspaceIndicator | null;
  containsActive: boolean;
  hostLabel: string | null;
  depth?: number;
  navigation: PluginSidebarViewProps["navigation"];
  theme: PluginSidebarViewProps["theme"];
  compact: boolean;
  onToggle: () => void;
}) {
  const project = useProject(reference);
  const [headerHovered, setHeaderHovered] = useState(false);
  const { colors } = theme;

  const openNewWorkspace = useCallback(() => {
    navigation.openProject(reference);
  }, [navigation, reference]);

  if (!project) {
    return null;
  }

  const effectiveDisplayName = displayNameOverride ?? project.displayName;
  const parsed = parseProjectGroup(
    effectiveDisplayName === project.displayName ? project : { ...project, displayName: effectiveDisplayName },
    groupingMode,
  );
  const label = parsed.projectLabel;
  const marginLeft = getProjectHeaderMarginLeft(depth);
  const projectIconName = project.kind === "git" ? "BookMarked" : "Box";

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        minHeight: compact ? 34 : 26,
        marginLeft,
        marginRight: 6,
        borderRadius: radius.medium,
        backgroundColor:
          headerHovered || (!isEmpty && collapsed && containsActive)
            ? colors.surface2
            : colors.surface1,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          isEmpty
            ? `在项目 ${effectiveDisplayName} 中新建工作区`
            : `${collapsed ? "展开" : "折叠"}项目 ${effectiveDisplayName}`
        }
        onPress={isEmpty ? openNewWorkspace : onToggle}
        onHoverIn={() => setHeaderHovered(true)}
        onHoverOut={() => setHeaderHovered(false)}
        style={({ pressed }) => ({
          flex: 1,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 7,
          paddingRight: 4,
          paddingVertical: compact ? space.sm : 6,
          gap: 5,
          borderRadius: radius.medium,
          backgroundColor: pressed ? colors.surface2 : "transparent",
        })}
      >
        {isEmpty ? (
          <>
            <View style={{ width: 12 }} />
            <Icon name={projectIconName} size={12} color={colors.foregroundMuted} />
          </>
        ) : (
          <>
            <Icon
              name={collapsed ? "ChevronRight" : "ChevronDown"}
              size={12}
              color={colors.foregroundMuted}
            />
            <Icon
              name={projectIconName}
              size={12}
              color={containsActive ? colors.accent : colors.foregroundMuted}
            />
          </>
        )}
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            minWidth: 0,
            color:
              !isEmpty && containsActive ? colors.foreground : colors.foregroundMuted,
            fontSize: font.small,
            fontWeight: isEmpty ? "500" : "600",
            lineHeight: 16,
            letterSpacing: 0.15,
          }}
        >
          {label}
        </Text>
        {hostLabel ? (
          <Text
            numberOfLines={1}
            style={{
              color: colors.foregroundMuted,
              fontSize: font.small,
              maxWidth: 72,
            }}
          >
            {hostLabel}
          </Text>
        ) : null}
        {collapsed && indicator ? (
          <IndicatorDot indicator={indicator} colors={colors} size={7} />
        ) : null}
        {isEmpty && pinnedCount > 0 ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: font.small }}>
            仅置顶 ({pinnedCount})
          </Text>
        ) : !isEmpty && collapsed ? (
          <Text
            style={{
              color: colors.foregroundMuted,
              fontSize: font.small,
              fontVariant: ["tabular-nums"],
            }}
          >
            {workspaceCount}
          </Text>
        ) : null}
      </Pressable>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`在 ${effectiveDisplayName} 中新建工作区`}
        onPress={openNewWorkspace}
        onHoverIn={() => setHeaderHovered(true)}
        onHoverOut={() => setHeaderHovered(false)}
        hitSlop={4}
        style={({ pressed }) => ({
          width: compact ? 32 : 24,
          height: compact ? 32 : 24,
          borderRadius: radius.medium,
          alignItems: "center",
          justifyContent: "center",
          marginRight: 2,
          backgroundColor: pressed ? colors.surface2 : "transparent",
          opacity: pressed || headerHovered ? 1 : 0.72,
        })}
      >
        <Icon name="Plus" size={14} color={colors.foregroundMuted} />
      </Pressable>
    </View>
  );
});

export interface WorkspaceRowBotBadge {
  readonly name: string;
  readonly avatar: {
    readonly kind: "icon" | "emoji" | "monogram" | "generated";
    readonly value: string;
    readonly accent: string;
  };
}

const BOT_LEAD_SLOT_SIZE = 34;

function parseHexChannels(hex: string): [number, number, number] | null {
  const full = alphaHex(hex, 1);
  if (!/^#[0-9a-f]{8}$/i.test(full)) return null;
  return [
    parseInt(full.slice(1, 3), 16),
    parseInt(full.slice(3, 5), 16),
    parseInt(full.slice(5, 7), 16),
  ];
}

function channelLuminance([r, g, b]: readonly [number, number, number]): number {
  const toLinear = (v: number) => {
    const n = v / 255;
    return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function readableAccentTint(accent: string, surface: string): string {
  const fg = parseHexChannels(accent);
  const bg = parseHexChannels(surface);
  if (!fg || !bg) return readableTextColor(accent, surface);
  const bgLum = channelLuminance(bg);
  const target = isDarkSurface(surface) ? 255 : 0;
  for (let step = 0; step <= 20; step += 1) {
    const ratio = step / 20;
    const candidate: [number, number, number] = [
      Math.round(fg[0] + (target - fg[0]) * ratio),
      Math.round(fg[1] + (target - fg[1]) * ratio),
      Math.round(fg[2] + (target - fg[2]) * ratio),
    ];
    const fgLum = channelLuminance(candidate);
    const contrast = (Math.max(fgLum, bgLum) + 0.05) / (Math.min(fgLum, bgLum) + 0.05);
    if (contrast >= 4.5) {
      return `#${candidate.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
    }
  }
  return readableTextColor(accent, surface);
}

function BotLeadAvatar({
  bot,
  indicator,
  surface,
  colors,
}: {
  bot: WorkspaceRowBotBadge;
  indicator: WorkspaceIndicator | null;
  surface: string;
  colors: PluginSidebarViewProps["theme"]["colors"];
}) {
  return (
    <View
      style={{
        width: BOT_LEAD_SLOT_SIZE,
        height: BOT_LEAD_SLOT_SIZE,
        alignItems: "center",
        justifyContent: "center",
        position: "relative",
        flexShrink: 0,
      }}
    >
      {bot.avatar.kind === "generated" ? (
        <GeneratedAvatar
          id={bot.avatar.value}
          size={BOT_LEAD_SLOT_SIZE}
          accent={bot.avatar.accent}
        />
      ) : (
        <View
          style={{
            width: 30,
            height: 30,
            borderRadius: 9,
            borderWidth: stroke.thin,
            borderColor: alphaHex(bot.avatar.accent, 0.55),
            backgroundColor: alphaHex(bot.avatar.accent, 0.14),
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {bot.avatar.kind === "icon" ? (
            <Icon name={bot.avatar.value} size={16} color={bot.avatar.accent} />
          ) : (
            <Text
              numberOfLines={1}
              style={{
                color: bot.avatar.accent,
                fontSize: 14,
                fontWeight: "700",
              }}
            >
              {bot.avatar.value}
            </Text>
          )}
        </View>
      )}
      {indicator ? (
        <View
          style={{
            position: "absolute",
            right: -1,
            bottom: 0,
            padding: 1.5,
            borderRadius: 999,
            backgroundColor: surface,
          }}
        >
          <IndicatorDot indicator={indicator} colors={colors} size={8} />
        </View>
      ) : null}
    </View>
  );
}

export interface WorkspaceRowBotContext {
  readonly resolveBot: (workspace: {
    readonly ref: { readonly key: string };
    readonly hostId: string;
    readonly metadata?: Readonly<Record<string, unknown>> | null;
  }) => WorkspaceRowBotBadge | null;
  readonly projectDisplayNameByKey: ReadonlyMap<string, string>;
  readonly hasBots?: boolean;
}

export const WorkspaceItemRow = memo(function WorkspaceItemRow({
  reference,
  active,
  effectivePinned,
  hasRunningAgent = false,
  hitstopActive,
  showProjectName,
  showDiffStat = true,
  nested = false,
  hostLabel,
  botContext,
  navigation,
  theme,
  compact,
  pendingStatus,
  onIgnorePending,
  onTogglePin,
  onRequestArchive,
  onCapture,
}: {
  reference: WorkspaceRef;
  active: boolean;
  effectivePinned: boolean;
  hasRunningAgent?: boolean;
  hitstopActive: boolean;
  showProjectName: boolean;
  showDiffStat?: boolean;
  nested?: boolean;
  hostLabel: string | null;
  botContext?: WorkspaceRowBotContext | null;
  navigation: PluginSidebarViewProps["navigation"];
  theme: PluginSidebarViewProps["theme"];
  compact: boolean;
  pendingStatus?: SidebarPendingSignal;
  onIgnorePending?: () => void;
  onTogglePin?: (ref: WorkspaceRef, currentPinned: boolean) => void;
  onRequestArchive?: (ref: WorkspaceRef, title: string) => void;
  onCapture?: (ref: WorkspaceRef, title: string) => void;
}) {
  const workspace = useWorkspace(reference);
  const [rowHovered, setRowHovered] = useState(false);

  const openWorkspace = useCallback(() => {
    navigation.openWorkspace(reference);
  }, [navigation, reference]);

  const handleTogglePin = useCallback(() => {
    onTogglePin?.(reference, effectivePinned);
  }, [onTogglePin, reference, effectivePinned]);

  const handleRequestArchive = useCallback(() => {
    if (!workspace || Boolean(workspace.archivingAt)) {
      return;
    }
    const title = workspace.title?.trim() || workspace.name;
    onRequestArchive?.(reference, title);
  }, [workspace, onRequestArchive, reference]);

  if (!workspace) {
    return null;
  }

  const { colors } = theme;
  const title = workspace.title?.trim() || workspace.name;
  const isArchiving = Boolean(workspace.archivingAt);

  const effectiveIndicator = resolveEffectiveWorkspaceIndicator(
    workspace.indicator,
    hasRunningAgent,
  );
  const effectiveIndicatorLabel = resolveEffectiveWorkspaceIndicatorLabel(
    workspace.indicator,
    workspace.indicatorLabel,
    hasRunningAgent,
  );

  const isUrgentFailed = effectiveIndicator === "failed";
  const isUrgentInput = effectiveIndicator === "needs_input";
  const impactRailColor = isUrgentFailed
    ? colors.statusDanger
    : isUrgentInput
      ? colors.statusWarning
      : null;

  const botBadge = showProjectName && botContext ? botContext.resolveBot(workspace) : null;
  const projectDisplayNameOverride = showProjectName && botContext && workspace.project?.key
    ? botContext.projectDisplayNameByKey.get(workspace.project.key) ?? null
    : null;
  const metaParts: string[] = [];
  if (showProjectName) {
    if (botBadge) {
      if (!projectDisplayNameOverride && workspace.projectDisplayName) {
        metaParts.push(workspace.projectDisplayName);
      }
    } else if (projectDisplayNameOverride ?? workspace.projectDisplayName) {
      metaParts.push(projectDisplayNameOverride ?? workspace.projectDisplayName);
    }
  }
  if (hostLabel) {
    metaParts.push(hostLabel);
  }
  if (workspace.branch && workspace.branch.trim().length > 0) {
    metaParts.push(workspace.branch.trim());
  }
  if (effectiveIndicator !== "done" && effectiveIndicatorLabel) {
    metaParts.push(effectiveIndicatorLabel);
  }
  const metaText = metaParts.join(" · ");
  const visibleDiffStat = showDiffStat ? formatWorkspaceDiffStat(workspace.diffStat) : null;
  const labelSummary = formatWorkspaceRowLabels(workspace.labels);
  const statusBadge = pendingStatus ? pendingLabel(pendingStatus) :
    isUrgentFailed ? "出错" : isUrgentInput ? "待确认" : null;
  const badgeColor = isUrgentFailed || statusBadge === "待介入" || statusBadge === "预览失败"
    ? colors.statusDanger : colors.statusWarning;
  const accessibilityLabel = [
    `打开工作区 ${title}`,
    botBadge ? `Bot ${botBadge.name}` : null,
    labelSummary.visible.length > 0 ? `标签 ${labelSummary.visible.join("、")}` : null,
    labelSummary.overflowCount > 0 ? `另有 ${labelSummary.overflowCount} 个标签` : null,
    statusBadge ? `状态 ${statusBadge}` : null,
  ].filter(Boolean).join("，");
  const labelPillStyle = {
    paddingHorizontal: space.xs,
    paddingVertical: 1,
    borderRadius: radius.small,
    backgroundColor: active || rowHovered ? colors.surface0 : colors.surface1,
    borderWidth: stroke.none,
  };
  const labelTextStyle = {
    color: colors.foregroundMuted,
    fontSize: font.small,
    fontWeight: "500",
    lineHeight: 16,
  } as const;
  const leftPadding = nested ? 9 : 12;
  const actionButtonSize = compact ? 32 : 26;
  const rowSurface = active
    ? colors.surface2
    : hitstopActive || rowHovered
      ? colors.surface1
      : colors.surface0;
  const alignWithBotLead = showProjectName && !nested && Boolean(botContext?.hasBots);
  const useBotLeadLayout = Boolean(botBadge) || alignWithBotLead;
  const baseLeftPadding = useBotLeadLayout ? Math.max(8, leftPadding - 4) : leftPadding;

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        marginLeft: nested ? 0 : 6,
        marginRight: 6,
        marginVertical: 1,
        borderRadius: radius.medium,
        overflow: "hidden",
        borderWidth: hitstopActive ? 1 : 0,
        borderColor: hitstopActive ? colors.accent : "transparent",
        backgroundColor: active
          ? colors.surface2
          : hitstopActive || rowHovered
            ? colors.surface1
            : "transparent",
        opacity: isArchiving ? 0.55 : 1,
      }}
    >
      {impactRailColor ? (
        <View
          style={{
            width: 3,
            alignSelf: "stretch",
            backgroundColor: impactRailColor,
          }}
        />
      ) : null}

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        onPress={openWorkspace}
        onLongPress={handleTogglePin}
        onHoverIn={() => setRowHovered(true)}
        onHoverOut={() => setRowHovered(false)}
        style={({ pressed }) => ({
          flex: 1,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "center",
          minHeight: compact ? 44 : 34,
          paddingLeft: impactRailColor ? Math.max(5, baseLeftPadding - 3) : baseLeftPadding,
          paddingRight: 4,
          paddingVertical: compact ? space.sm : 6,
          gap: useBotLeadLayout ? 10 : 8,
          backgroundColor: pressed && !active ? colors.surface1 : "transparent",
        })}
      >
        {botBadge ? (
          <BotLeadAvatar
            bot={botBadge}
            indicator={effectiveIndicator}
            surface={rowSurface}
            colors={colors}
          />
        ) : alignWithBotLead ? (
          <View
            style={{
              width: BOT_LEAD_SLOT_SIZE,
              height: BOT_LEAD_SLOT_SIZE,
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <IndicatorDot indicator={effectiveIndicator} colors={colors} size={8} />
          </View>
        ) : (
          <IndicatorDot indicator={effectiveIndicator} colors={colors} size={8} />
        )}
        <View style={{ flex: 1, minWidth: 0 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text
              numberOfLines={1}
              style={{
                flex: 1,
                minWidth: 0,
                color: colors.foreground,
                fontSize: font.body,
                lineHeight: 20,
                fontWeight: active || isUrgentFailed || isUrgentInput ? "500" : "400",
              }}
            >
              {title}
            </Text>
            {labelSummary.visible.length > 0 || labelSummary.overflowCount > 0 ? (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.xs,
                  maxWidth: statusBadge ? "30%" : "40%",
                  minWidth: 0,
                  flexShrink: 0,
                  overflow: "hidden",
                }}
              >
                {labelSummary.visible.map((label) => (
                  <View
                    key={label.toLowerCase()}
                    style={{
                      ...labelPillStyle,
                      maxWidth: 108,
                      minWidth: 0,
                      flexShrink: 1,
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={labelTextStyle}
                    >
                      {label}
                    </Text>
                  </View>
                ))}
                {labelSummary.overflowCount > 0 ? (
                  <View
                    style={{
                      ...labelPillStyle,
                      flexShrink: 0,
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={{
                        ...labelTextStyle,
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {`+${labelSummary.overflowCount}`}
                    </Text>
                  </View>
                ) : null}
              </View>
            ) : null}
            {statusBadge ? (
              <View
                style={{
                  paddingHorizontal: 5,
                  paddingVertical: 1,
                  borderRadius: 4,
                  backgroundColor: active ? colors.surface0 : colors.surface2,
                  borderWidth: stroke.thin,
                  borderColor: badgeColor,
                  flexShrink: 0,
                }}
              >
                <Text
                  style={{
                    color: readableTextColor(badgeColor, active ? colors.surface0 : colors.surface2),
                    fontSize: font.small,
                    fontWeight: "700",
                    lineHeight: 16,
                  }}
                >
                  {statusBadge}
                </Text>
              </View>
            ) : null}
          </View>
          {botBadge || metaText.length > 0 || visibleDiffStat ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                minWidth: 0,
              }}
            >
              {botBadge ? (
                <Text
                  numberOfLines={1}
                  style={{
                    color: readableAccentTint(botBadge.avatar.accent, rowSurface),
                    fontSize: font.small,
                    fontWeight: "500",
                    lineHeight: 16,
                    flexShrink: 0,
                  }}
                >
                  {botBadge.name}
                </Text>
              ) : null}
              {metaText.length > 0 ? (
                <Text
                  numberOfLines={1}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    color: isUrgentFailed
                      ? colors.statusDanger
                      : isUrgentInput || effectiveIndicator === "attention"
                        ? colors.statusWarning
                        : colors.foregroundMuted,
                    fontSize: font.small,
                    lineHeight: 16,
                  }}
                >
                  {botBadge ? `· ${metaText}` : metaText}
                </Text>
              ) : null}
              {visibleDiffStat ? (
                <DiffStatBadge diffStat={visibleDiffStat} colors={colors} />
              ) : null}
            </View>
          ) : null}
        </View>
      </Pressable>

      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 2,
          marginRight: 4,
          flexShrink: 0,
        }}
      >
        {pendingStatus?.kind === "decision" && onIgnorePending ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`忽略本轮待决策 ${title}`}
            disabled={isArchiving}
            onPress={onIgnorePending}
            style={({ pressed }) => ({
              minHeight: actionButtonSize,
              justifyContent: "center",
              paddingHorizontal: space.xs,
              borderRadius: radius.medium,
              backgroundColor: pressed ? colors.surface2 : "transparent",
            })}
          >
            <Text style={labelTextStyle}>忽略</Text>
          </Pressable>
        ) : null}
        {onTogglePin ? <Pressable
          accessibilityRole="button"
          accessibilityLabel={effectivePinned ? `取消置顶 ${title}` : `置顶 ${title}`}
          disabled={isArchiving}
          onPress={handleTogglePin}
          onHoverIn={() => setRowHovered(true)}
          onHoverOut={() => setRowHovered(false)}
          hitSlop={4}
          style={({ pressed }) => ({
            width: actionButtonSize,
            height: actionButtonSize,
            borderRadius: radius.medium,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: pressed ? colors.surface2 : "transparent",
            opacity: hitstopActive
              ? 1
              : effectivePinned
                ? 0.95
                : rowHovered || active || compact
                  ? 0.8
                  : 0.42,
          })}
        >
          <Icon
            name={hitstopActive ? "Check" : effectivePinned ? "PinOff" : "Pin"}
            size={14}
            color={hitstopActive || effectivePinned ? colors.accent : colors.foregroundMuted}
          />
        </Pressable> : null}

        {onCapture && <Pressable accessibilityRole="button" accessibilityLabel={`转入待办 ${title}`}
          disabled={isArchiving} onPress={() => onCapture(reference, title)}
          onHoverIn={() => setRowHovered(true)} onHoverOut={() => setRowHovered(false)}
          style={({ pressed }) => ({
            width: actionButtonSize, height: actionButtonSize, borderRadius: radius.medium,
            alignItems: "center", justifyContent: "center",
            backgroundColor: pressed ? colors.surface2 : "transparent",
            opacity: isArchiving ? 0.35 : rowHovered || active || compact ? 0.85 : 0.48,
          })}>
          <Icon name="ListChecks" size={14} color={colors.foregroundMuted} />
        </Pressable>}
        {onRequestArchive ? <Pressable
          accessibilityRole="button"
          accessibilityLabel={`归档工作区 ${title}`}
          disabled={isArchiving}
          onPress={handleRequestArchive}
          onHoverIn={() => setRowHovered(true)}
          onHoverOut={() => setRowHovered(false)}
          hitSlop={4}
          style={({ pressed }) => ({
            width: actionButtonSize,
            height: actionButtonSize,
            borderRadius: radius.medium,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: pressed ? colors.surface2 : "transparent",
            opacity: isArchiving ? 0.35 : rowHovered || active || compact ? 0.85 : 0.48,
          })}
        >
          <Icon name="Archive" size={14} color={colors.foregroundMuted} />
        </Pressable> : null}
      </View>
    </View>
  );
});
