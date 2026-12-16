import { type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import type { FactoryRun } from "../../shared/factory";
import { Button } from "../ui/primitives";
import { font, radius, space } from "../ui/tokens";
import {
  deriveRunStatus,
  FACTORY_COPY,
  formatRunStageSummary,
  gateKindLabel,
  isRunWorkspaceArchived,
  needsUserAttention,
  runStatusPresentation,
  runTitle,
  safeFactoryUrl,
  stageTitle,
  type FactoryTone,
} from "./model";
import {
  cleanProjectLabel,
  formatCompactTime,
  isDeletableRun,
  type OverviewDensity,
  type OverviewGroup,
} from "./overview-model";
import { isPreviewReady, isReleasePromoting } from "./preview-model";
import {
  FactoryButton,
  FactoryLink,
  FactoryTag,
  FactoryText,
  StatusDot,
  factoryStyles,
  type FactoryTheme,
} from "./ui";

function pureRunTitle(run: FactoryRun): string {
  const trimmed = run.title.trim();
  return trimmed || runTitle(run);
}

function rowDotTone(run: FactoryRun): FactoryTone {
  const [, statusTone] = runStatusPresentation(run);
  if (!needsUserAttention(run) && isPreviewReady(run)) return "success";
  return statusTone;
}

function formatRowStatusText(run: FactoryRun): string {
  if (run.pendingPermission) {
    const title = run.pendingPermission.title.trim();
    return title ? `待授权 · ${title}` : "待授权";
  }
  if (run.pendingGate) {
    return run.pendingGate.title.trim() || gateKindLabel(run.pendingGate.kind);
  }
  if (run.detached) return "待接回";
  if (run.status === "stopping") return "停止中";
  if (run.status === "stop_unconfirmed") return "停止未确认";
  if (run.status === "paused") return `已暂停 · ${stageTitle(run, run.currentStageId)}`;
  if (run.status === "failed") return `失败 · ${stageTitle(run, run.currentStageId)}`;
  if (isReleasePromoting(run)) return "测试机上线中";
  if (isPreviewReady(run)) {
    const report = run.testReport;
    if (report && (report.status === "failed" || report.failed > 0)) {
      return `预览就绪 · 失败 ${report.failed}`;
    }
    if (report && report.status === "passed") {
      return `预览就绪 · 通过 ${report.passed}`;
    }
    return "预览就绪";
  }
  return formatRunStageSummary(run);
}

function resolveDirectLink(run: FactoryRun): { label: string; url: string } | null {
  if (isPreviewReady(run) && run.previewEnv?.previewUrl) {
    const previewUrl = safeFactoryUrl(run.previewEnv.previewUrl);
    if (previewUrl) return { label: "打开预览", url: previewUrl };
  }
  if (run.releaseStatus?.url) {
    const releaseUrl = safeFactoryUrl(run.releaseStatus.url);
    if (releaseUrl) return { label: "打开测试机", url: releaseUrl };
  }
  return null;
}

export function FactoryWorkbenchRow({
  theme,
  run,
  selected = false,
  showAction = false,
  onSelect,
  onReview,
}: {
  theme: FactoryTheme;
  run: FactoryRun;
  selected?: boolean;
  showAction?: boolean;
  onSelect(run: FactoryRun): void;
  onReview?(run: FactoryRun): void;
}) {
  const { colors } = theme;
  const attention = needsUserAttention(run);
  const dotTone = rowDotTone(run);
  const title = pureRunTitle(run);
  const timeText = formatCompactTime(run.updatedAt);
  const subtitle = [cleanProjectLabel(run), formatRowStatusText(run)].filter(Boolean).join(" · ");
  const directLink = showAction && !attention ? resolveDirectLink(run) : null;
  const hasRightAction = showAction && (attention || Boolean(directLink));
  const titleSize = theme.fontSize?.base ?? font.body;

  const body = (
    <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, minWidth: 0 }}>
        <StatusDot theme={theme} tone={dotTone} size={8} />
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            minWidth: 0,
            color: colors.foreground,
            fontSize: titleSize,
            lineHeight: Math.round(titleSize * 1.35),
            fontWeight: "600",
          }}
        >
          {title}
        </Text>
        {timeText ? <FactoryText theme={theme} kind="small" tone="muted" lines={1}>{timeText}</FactoryText> : null}
      </View>
      <View style={{ paddingLeft: 16, minWidth: 0 }}>
        <FactoryText theme={theme} kind="small" tone="muted" lines={1}>{subtitle}</FactoryText>
      </View>
    </View>
  );

  const containerStyle = {
    flexDirection: "row" as const,
    alignItems: "center" as const,
    gap: space.sm,
    minHeight: 60,
    backgroundColor: selected ? colors.surface2 : colors.surface1,
    borderLeftWidth: selected ? 2 : 0,
    borderLeftColor: selected ? colors.accent : "transparent",
    borderRadius: radius.medium,
    paddingHorizontal: space.md,
    paddingVertical: 10,
  };

  if (!hasRightAction) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected }}
        onPress={() => onSelect(run)}
        style={({ pressed }) => ({ ...containerStyle, opacity: pressed ? 0.72 : 1 })}
      >
        {body}
      </Pressable>
    );
  }

  return (
    <View style={containerStyle}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected }}
        onPress={() => onSelect(run)}
        style={({ pressed }) => ({ flex: 1, minWidth: 0, opacity: pressed ? 0.72 : 1 })}
      >
        {body}
      </Pressable>
      <View style={{ flexShrink: 0 }}>
        {attention ? (
          <FactoryButton
            theme={theme}
            size="sm"
            variant="primary"
            label={FACTORY_COPY.ctaReview}
            onPress={() => (onReview ?? onSelect)(run)}
          />
        ) : directLink ? (
          <FactoryLink theme={theme} label={directLink.label} url={directLink.url} />
        ) : null}
      </View>
    </View>
  );
}

function OverviewRun({
  screenProps,
  run,
  workspaceArchived,
  managing,
  selected,
  hideRedundantStatusTag,
  onInspect,
  onReviewOnDesk,
  onToggleSelect,
}: {
  screenProps: PluginScreenProps;
  run: FactoryRun;
  workspaceArchived: boolean;
  managing: boolean;
  selected: boolean;
  hideRedundantStatusTag?: boolean;
  onInspect(run: FactoryRun): void;
  onReviewOnDesk(run: FactoryRun): void;
  onToggleSelect(runId: string): void;
}) {
  const theme: FactoryTheme = screenProps.theme;
  const { colors } = theme;
  const attention = needsUserAttention(run);
  const deletable = isDeletableRun(run);
  const selectable = managing && deletable;
  const showDeskAction = attention && !managing;
  const derived = deriveRunStatus(run);
  const showStatusTag = !(hideRedundantStatusTag && (derived === "completed" || derived === "canceled"));
  const [label, tone] = runStatusPresentation(run);
  const title = pureRunTitle(run);
  const timeText = formatCompactTime(run.updatedAt);
  const metaText = [
    cleanProjectLabel(run),
    workspaceArchived ? "已归档" : null,
    formatRowStatusText(run),
  ].filter(Boolean).join(" · ");
  const directLink = !managing && !attention ? resolveDirectLink(run) : null;
  const hasAction = showDeskAction || Boolean(directLink);
  const titleSize = theme.fontSize?.base ?? font.body;

  const info = (
    <>
      {managing && (
        <View style={{ opacity: selectable ? 1 : 0.35 }}>
          <Icon
            name={selectable && selected ? "CheckSquare" : "Square"}
            size={17}
            color={selectable && selected ? colors.accent : colors.foregroundMuted}
          />
        </View>
      )}
      <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
        <View style={{ flexDirection: "row", flexWrap: "nowrap", alignItems: "center", gap: space.sm, minWidth: 0 }}>
          {showStatusTag ? (
            <FactoryTag theme={theme} label={label} tone={tone} />
          ) : (
            <StatusDot theme={theme} tone={rowDotTone(run)} size={8} />
          )}
          <Text
            numberOfLines={1}
            style={{
              flex: 1,
              minWidth: 0,
              color: colors.foreground,
              fontSize: titleSize,
              lineHeight: Math.round(titleSize * 1.35),
              fontWeight: "600",
            }}
          >
            {title}
          </Text>
          {timeText ? <FactoryText theme={theme} kind="small" tone="muted" lines={1}>{timeText}</FactoryText> : null}
        </View>
        <View style={{ minWidth: 0 }}>
          <FactoryText theme={theme} kind="small" tone="muted" lines={1}>{metaText}</FactoryText>
        </View>
      </View>
    </>
  );

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        minHeight: 60,
        backgroundColor: colors.surface1,
        borderWidth: selected ? 1 : 0,
        borderColor: selected ? colors.accent : colors.border,
        borderLeftWidth: attention ? 3 : selected ? 1 : 0,
        borderLeftColor: attention ? colors.statusWarning : selected ? colors.accent : colors.border,
        borderRadius: radius.medium,
        paddingVertical: 10,
        paddingHorizontal: space.md,
      }}
    >
      <Pressable
        accessibilityRole={managing ? "checkbox" : "button"}
        accessibilityLabel={managing && !deletable ? `${title} · 仅可选择已完成或已终止的任务` : undefined}
        accessibilityState={managing ? { checked: selectable && selected, disabled: !selectable } : undefined}
        disabled={managing && !selectable}
        onPress={() => {
          if (!managing) onInspect(run);
          else if (selectable) onToggleSelect(run.id);
        }}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          flex: 1,
          minWidth: 0,
          opacity: pressed ? 0.72 : 1,
        })}
      >
        {info}
      </Pressable>
      {hasAction && (
        <View style={{ flexShrink: 0 }}>
          {showDeskAction ? (
            <FactoryButton
              theme={theme}
              size="sm"
              variant="primary"
              icon="ShieldCheck"
              label={FACTORY_COPY.ctaReview}
              onPress={() => onReviewOnDesk(run)}
            />
          ) : directLink ? (
            <FactoryLink theme={theme} label={directLink.label} url={directLink.url} />
          ) : null}
        </View>
      )}
    </View>
  );
}

export function FactoryOverviewSection({
  screenProps,
  group,
  activeWorkspaceIds,
  hostOnline,
  managing,
  selectedIds,
  collapsed,
  visibleLimit,
  hideRedundantStatusTag,
  onToggleCollapse,
  onShowMore,
  onInspect,
  onReviewOnDesk,
  onToggleSelect,
}: {
  screenProps: PluginScreenProps;
  group: OverviewGroup;
  activeWorkspaceIds: ReadonlySet<string>;
  hostOnline: boolean;
  density?: OverviewDensity;
  readOnly: boolean;
  managing: boolean;
  selectedIds: ReadonlySet<string>;
  collapsed: boolean;
  visibleLimit: number;
  hideRedundantStatusTag?: boolean;
  onToggleCollapse(): void;
  onShowMore(): void;
  onInspect(run: FactoryRun): void;
  onReviewOnDesk(run: FactoryRun): void;
  onToggleSelect(runId: string): void;
  onDeleteRun?(runId: string): Promise<void>;
}) {
  const { theme } = screenProps;
  const remaining = group.runs.length - visibleLimit;

  return (
    <View style={{ gap: 6 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: !collapsed }}
        onPress={onToggleCollapse}
        style={({ pressed }) => ({ ...factoryStyles.row, minHeight: 32, opacity: pressed ? 0.7 : 1 })}
      >
        <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} size={16} color={theme.colors.foregroundMuted} />
        <FactoryText theme={theme} kind="title">{group.title}</FactoryText>
        <FactoryTag theme={theme} label={String(group.runs.length)} tone={group.tone} />
      </Pressable>
      {!collapsed && (
        <>
          {group.runs.slice(0, visibleLimit).map(run => (
            <OverviewRun
              key={run.id}
              screenProps={screenProps}
              run={run}
              workspaceArchived={isRunWorkspaceArchived(run.workspaceId, activeWorkspaceIds, hostOnline)}
              managing={managing}
              selected={selectedIds.has(run.id)}
              hideRedundantStatusTag={hideRedundantStatusTag}
              onInspect={onInspect}
              onReviewOnDesk={onReviewOnDesk}
              onToggleSelect={onToggleSelect}
            />
          ))}
          {remaining > 0 && (
            <Button
              theme={theme}
              variant="ghost"
              size="sm"
              icon="ChevronDown"
              tone="muted"
              label={`展开更多（剩余 ${remaining} 份）`}
              onPress={onShowMore}
            />
          )}
        </>
      )}
    </View>
  );
}
