import type { PluginSidebarViewProps } from "@getpaseo/plugin/client";
import { StyleSheet } from "react-native";
import { font, radius, space } from "../ui/tokens";

export type SidebarThemeColors = PluginSidebarViewProps["theme"]["colors"];

export const sidebarStyles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    paddingTop: 4,
    paddingBottom: 20,
  },
  headerContainer: {
    paddingHorizontal: 8,
    paddingTop: 6,
    paddingBottom: 8,
    borderBottomWidth: 1,
    gap: space.sm,
  },
  searchRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  searchFieldWrap: {
    flex: 1,
    minWidth: 0,
  },
  optionsToggleButton: {
    width: 44,
    height: 44,
    borderRadius: radius.medium,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
  },
  hiddenUnreadBadge: {
    position: "absolute",
    top: 2,
    right: 2,
    minWidth: 16,
    height: 16,
    paddingHorizontal: 3,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  hiddenUnreadBadgeText: {
    fontSize: 10,
    fontWeight: "700",
    lineHeight: 12,
    fontVariant: ["tabular-nums"],
  },
  optionsActiveDot: {
    position: "absolute",
    top: 5,
    right: 5,
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  optionsPanel: {
    gap: space.sm,
    paddingTop: 2,
  },
  hiddenUnreadBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: radius.medium,
    borderWidth: 1,
  },
  hiddenUnreadBannerText: {
    flex: 1,
    minWidth: 0,
    fontSize: font.small,
    lineHeight: 16,
  },
  optionsButtonRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.sm,
  },
  hostPickerRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space.xs,
  },
  hostPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 8,
    minHeight: 36,
    maxWidth: "100%",
    borderRadius: radius.medium,
  },
  hostStatusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  hostPillLabel: {
    fontSize: font.small,
    maxWidth: 100,
  },
  bannerStack: {
    paddingHorizontal: 8,
    paddingTop: 6,
    gap: 4,
  },
  bannerCard: {
    borderRadius: radius.medium,
    borderWidth: 1,
    overflow: "hidden",
  },
  bannerRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 9,
    paddingVertical: 6,
    gap: space.sm,
  },
  bannerRowCompact: {
    paddingVertical: 8,
  },
  bannerTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: font.small,
    lineHeight: 16,
  },
  tabularSmallText: {
    fontSize: font.small,
    fontVariant: ["tabular-nums"],
  },
  bannerCloseButton: {
    width: 32,
    height: 32,
    borderRadius: radius.medium,
    alignItems: "center",
    justifyContent: "center",
  },
  progressTrack: {
    height: 2,
    width: "100%",
  },
  progressFill: {
    height: 2,
  },
  committingCard: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 9,
    paddingVertical: 6,
    gap: 8,
    borderRadius: radius.medium,
    borderWidth: 1,
  },
  committingText: {
    flex: 1,
    fontSize: font.small,
  },
  actionErrorBanner: {
    marginHorizontal: 8,
    marginTop: 6,
    paddingHorizontal: 9,
    paddingVertical: 6,
    borderRadius: radius.medium,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  actionErrorText: {
    flex: 1,
    minWidth: 0,
    fontSize: font.small,
    lineHeight: 16,
  },
  actionErrorCloseButton: {
    padding: 2,
  },
  collapsibleSectionWrap: {
    paddingBottom: 4,
  },
  collapsibleSectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 28,
    paddingHorizontal: 10,
    paddingVertical: 4,
    marginHorizontal: 4,
    borderRadius: radius.medium,
    gap: space.sm,
  },
  collapsibleSectionHeaderCompact: {
    minHeight: 34,
  },
  sectionTitle: {
    fontSize: font.small,
    fontWeight: "600",
    lineHeight: 16,
    flex: 1,
  },
  countBadge: {
    minWidth: 20,
    paddingHorizontal: 6,
    height: 18,
    borderRadius: radius.medium,
    alignItems: "center",
    justifyContent: "center",
  },
  countBadgeText: {
    fontSize: font.small,
    fontVariant: ["tabular-nums"],
  },
  sectionDivider: {
    height: 1,
    marginHorizontal: 10,
    marginTop: 6,
  },
  pinnedSectionWrap: {
    paddingBottom: 6,
  },
  pinnedHeader: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    paddingTop: 6,
    paddingBottom: 4,
    gap: space.sm,
  },
  projectNodeWrap: {
    marginTop: 2,
  },
  projectNodeWithWorkspaces: {
    marginBottom: 6,
  },
  workspaceRail: {
    paddingLeft: 7,
    marginTop: 3,
  },
  idleProjectsHint: {
    paddingHorizontal: 14,
    paddingTop: 14,
    paddingBottom: 6,
  },
  idleProjectsHintText: {
    fontSize: font.small,
    lineHeight: 18,
  },
  emptySectionWrap: {
    marginTop: 8,
  },
  emptySectionDivider: {
    height: 1,
    marginHorizontal: 10,
    marginBottom: 4,
  },
  emptySectionToggle: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 30,
    paddingLeft: 8,
    paddingRight: 10,
    paddingVertical: 4,
    marginHorizontal: 4,
    borderRadius: radius.medium,
    gap: space.sm,
  },
  emptySectionToggleCompact: {
    minHeight: 36,
    paddingVertical: 6,
  },
  emptyStateWrap: {
    paddingHorizontal: 16,
    paddingVertical: 28,
    alignItems: "center",
    gap: 8,
  },
  emptyStateWrapConnecting: {
    gap: 10,
  },
  emptyStateMessage: {
    fontSize: font.body,
    textAlign: "center",
  },
  clearSearchButton: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: radius.medium,
    borderWidth: 1,
  },
  clearSearchText: {
    fontSize: font.small,
    fontWeight: "500",
  },
  degradedNotice: {
    fontSize: font.small,
    paddingHorizontal: 12,
    paddingTop: 8,
  },
});

export function hostStatusColor(
  status: string,
  colors: SidebarThemeColors,
): string {
  if (status === "online") {
    return colors.statusSuccess;
  }
  if (status === "connecting") {
    return colors.statusWarning;
  }
  return colors.statusDanger;
}
