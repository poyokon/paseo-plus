import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const SIDEBAR_VIEW_ID = "grouped-projects";
export const SIDEBAR_VIEW_SETTINGS_ID = "sidebar-view";

export const sidebarGroupingModeSchema = z.enum(["prefix", "path"]);
export type SidebarGroupingMode = z.infer<typeof sidebarGroupingModeSchema>;

export const sidebarViewSettingsSchema = z.object({
  groupingMode: sidebarGroupingModeSchema.default("prefix"),
  collapsedGroups: z.array(z.string()).default([]),
  collapsedProjects: z.array(z.string()).default([]),
  hideEmptyProjects: z.boolean().default(true),
  emptySectionExpanded: z.boolean().default(false),
  unreadSectionCollapsed: z.boolean().default(false),
  pendingSectionCollapsed: z.boolean().default(false),
  botsSectionCollapsed: z.boolean().default(false),
  runningSectionCollapsed: z.boolean().default(false),
  factoryTaskSectionCollapsed: z.boolean().default(false),
  factoryRunningSectionCollapsed: z.boolean().default(false),
  recentSectionCollapsed: z.boolean().default(false),
  hideBotThreads: z.boolean().default(true),
  showDiffStat: z.boolean().default(true),
});

export type SidebarViewSettings = z.infer<typeof sidebarViewSettingsSchema>;

export const DEFAULT_SIDEBAR_VIEW_SETTINGS: SidebarViewSettings = {
  groupingMode: "prefix",
  collapsedGroups: [],
  collapsedProjects: [],
  hideEmptyProjects: true,
  emptySectionExpanded: false,
  unreadSectionCollapsed: false,
  pendingSectionCollapsed: false,
  botsSectionCollapsed: false,
  runningSectionCollapsed: false,
  factoryTaskSectionCollapsed: false,
  factoryRunningSectionCollapsed: false,
  recentSectionCollapsed: false,
  hideBotThreads: true,
  showDiffStat: true,
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const sidebarViewSettings = defineSettings({
  id: SIDEBAR_VIEW_SETTINGS_ID,
  scope: "device",
  version: 2,
  schema: sidebarViewSettingsSchema,
  migrate(values, fromVersion) {
    if (fromVersion < 2 && isPlainRecord(values)) {
      return {
        ...values,
        hideBotThreads: true,
      };
    }
    return values;
  },
});
