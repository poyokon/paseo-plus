import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { BOT_ID_METADATA_KEY, BOT_TOPIC_WORKSPACE_METADATA_KEY } from "./bots";
import { FACTORY_WORKSPACE_OWNER_KEY } from "./factory";

export const WORKSPACE_SOURCE = "paseo-plus.workspaceSource";
export const SUPERVISOR_AGENT = "paseo-plus.supervisorAgentId";
export const DEFAULT_PREFIX = "主管｜";
export const supervisorSchema = z.object({
  autoName: z.boolean().default(true),
  prefix: z.string().trim().min(1).max(24).default(DEFAULT_PREFIX),
  label: z.string().trim().max(40).default("主管创建"),
  showInRecent: z.boolean().default(true),
  remindAfterMerge: z.boolean().default(true),
  autoArchiveBotLocal: z.boolean().default(false),
  autoArchiveBot: z.boolean().default(false),
  autoArchive: z.boolean().default(false),
  archiveClosedTasks: z.boolean().default(false),
  deleteMergedBranch: z.boolean().default(false),
});
export type SupervisorSettings = z.infer<typeof supervisorSchema>;
export const supervisorSettings = defineSettings({
  id: "supervisor-workspaces", scope: "host", version: 1, schema: supervisorSchema,
});

export function isSupervisorSource(metadata?: Readonly<Record<string, unknown>> | null) {
  return metadata?.[WORKSPACE_SOURCE] === "supervisor" &&
    ![BOT_ID_METADATA_KEY, BOT_TOPIC_WORKSPACE_METADATA_KEY, FACTORY_WORKSPACE_OWNER_KEY,
      "paseo-plus.factory.runId"].some((key) => Object.hasOwn(metadata, key));
}

export function showSupervisorInRecent(
  workspace: { metadata?: Readonly<Record<string, unknown>>; kind: string; parentWorkspace?: unknown },
  show: boolean,
) {
  return show || workspace.kind !== "worktree" || !workspace.parentWorkspace || !isSupervisorSource(workspace.metadata);
}

export function supervisorTitle(title: string, settings: SupervisorSettings) {
  let task = title.trim();
  while (task.startsWith(DEFAULT_PREFIX)) task = task.slice(DEFAULT_PREFIX.length).trimStart();
  if (!settings.autoName) return task || title;
  if (task.startsWith(settings.prefix)) return task;
  return settings.prefix + (task || "任务");
}
