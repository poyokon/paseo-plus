import { createHash } from "node:crypto";
import type { FactoryRun, PermissionEvent } from "../../shared/factory";

export function permissionKey(run: FactoryRun, agentId: string, requestId: string) {
  const term = run.roleAgents[run.currentRole]?.termId ?? run.currentRole;
  return createHash("sha256").update(JSON.stringify([run.id, term, agentId, requestId])).digest("hex");
}

export function observePermission(run: FactoryRun, key: string, at: string) {
  return run.permissionEvents?.find(event => event.key === key) ??
    { key, stage: run.currentStageId, role: run.currentRole, observedAt: at } as PermissionEvent;
}

export function recordPermission(run: FactoryRun, event: PermissionEvent): FactoryRun {
  const events = [...(run.permissionEvents ?? [])];
  const i = events.findIndex(item => item.key === event.key);
  if (i < 0) events.push(event);
  else events[i] = event;
  return { ...run, permissionEvents: events, permissionVersion: (run.permissionVersion ?? 0) + 1 };
}

export function shouldNotify(event: PermissionEvent, deduplicate: boolean) {
  if (event.response || event.respondedAt) return false;
  const attempts = event.notificationAttempts ?? 0;
  if (event.notification === "failed") return attempts < 3;
  if (event.notification === "claimed" || event.notification === "unknown") {
    return attempts < 3 && (!deduplicate || !(event.panelAt || event.timelineAt));
  }
  return !event.notification || !deduplicate;
}
