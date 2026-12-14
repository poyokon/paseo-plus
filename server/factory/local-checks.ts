import { FACTORY_LOCAL_CHECKS } from "../../shared/factory";

export type LocalChecks = {
  workspaceId: string;
  cwd: string;
  messageId: string;
  prompt: string;
  requirement: string;
  current: () => boolean;
  pending?: { id: string; done: Promise<void> };
};

const workers = new Map<string, LocalChecks>();

export function registerLocalChecks(agentId: string, checks: LocalChecks) {
  workers.set(agentId, checks);
  return () => {
    if (workers.get(agentId) === checks) workers.delete(agentId);
  };
}

export function localChecksFor(agentId: string) {
  const checks = workers.get(agentId);
  return checks?.current() ? checks : undefined;
}

export function isLocalCheck(command: string) {
  return FACTORY_LOCAL_CHECKS.some(check => check === command);
}
