import { canAutoMerge, canOpenPr } from "./conversation-policy";
import type { FactoryCheckRun, FactoryEvent, FactoryRun } from "../../shared/factory";
import type { ConversationNotificationEvent } from "./conversation-notifications";

const NO_CHECK_RUNS_UNVERIFIED_NOTE = "尚未执行自动验证命令";

const REVIEW_CYCLE_RESET_EVENT_KINDS: ReadonlySet<string> = new Set([
  "review_ready",
  "review_cap_reached",
  "run_retried",
  "run_resumed",
]);

const DELIVERY_IN_PROGRESS_EVENT_KINDS: ReadonlySet<string> = new Set([
  "pr_opening",
  "pr_opened",
  "ci_waiting",
  "pr_merging",
]);

const DELIVERY_BLOCKED_EVENT_KINDS: ReadonlySet<string> = new Set([
  "ci_failed",
  "ci_timeout",
  "ci_error",
  "autopilot_paused",
  "autopilot_failed",
  "pr_failed",
  "merge_failed",
  "delivery_failed",
]);

const DELIVERY_AWAITING_MERGE_EVENT_KINDS: ReadonlySet<string> = new Set([
  "pr_ready",
  "pr_ready_for_merge",
  "ready_for_merge",
  "awaiting_merge",
  "pr_awaiting_merge",
]);

type DeliveryLifecycleState = "none" | "in_progress" | "blocked" | "awaiting_merge";

function readOriginAgentId(run: FactoryRun): string | null {
  if (typeof run.originAgentId !== "string") {
    return null;
  }
  const trimmed = run.originAgentId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isCanceled(run: FactoryRun): boolean {
  return run.phase === "canceled" || run.status === "canceled";
}

function isDone(run: FactoryRun): boolean {
  return run.phase === "done" || run.status === "done";
}

function parseTimestamp(iso: string | null | undefined): number {
  if (!iso) {
    return 0;
  }
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isCheckFailed(check: FactoryCheckRun): boolean {
  return check.exitCode !== 0 || (typeof check.failed === "number" && check.failed > 0);
}

function latestCheckRunsByCommand(checkRuns: readonly FactoryCheckRun[]): FactoryCheckRun[] {
  const latestByCommand = new Map<string, { run: FactoryCheckRun; timestamp: number; index: number }>();
  for (let index = 0; index < checkRuns.length; index += 1) {
    const checkRun = checkRuns[index];
    const command = checkRun.command.trim() || checkRun.id;
    const key = `${checkRun.repoId?.trim() ?? ""}::${command}`;
    const timestamp = parseTimestamp(checkRun.at);
    const previous = latestByCommand.get(key);
    if (
      !previous ||
      timestamp > previous.timestamp ||
      (timestamp === previous.timestamp && index > previous.index)
    ) {
      latestByCommand.set(key, { run: checkRun, timestamp, index });
    }
  }
  return [...latestByCommand.values()].map((entry) => entry.run);
}

function currentReviewCycleEvents(events: readonly FactoryEvent[]): readonly FactoryEvent[] {
  let startIndex = 0;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.phase !== "review" || REVIEW_CYCLE_RESET_EVENT_KINDS.has(event.kind)) {
      startIndex = index + 1;
      break;
    }
  }
  return events.slice(startIndex);
}

function readDeliveryLifecycleState(run: FactoryRun): DeliveryLifecycleState {
  const cycleEvents = currentReviewCycleEvents(run.events ?? []);
  for (let index = cycleEvents.length - 1; index >= 0; index -= 1) {
    const kind = cycleEvents[index].kind;
    if (DELIVERY_BLOCKED_EVENT_KINDS.has(kind)) {
      return "blocked";
    }
    if (DELIVERY_AWAITING_MERGE_EVENT_KINDS.has(kind)) {
      return "awaiting_merge";
    }
    if (DELIVERY_IN_PROGRESS_EVENT_KINDS.has(kind)) {
      return "in_progress";
    }
    if (kind === "ci_passed") {
      return run.executionKind === "git-code" && canAutoMerge(run, true) ? "in_progress" : "awaiting_merge";
    }
  }
  return "none";
}

function isUserPaused(run: FactoryRun): boolean {
  const events = run.events ?? [];
  const latestEvent = events[events.length - 1];
  return latestEvent?.kind === "run_paused" && latestEvent.slot === "user" && !run.lastError?.trim();
}

function classifyReviewReady(run: FactoryRun): ConversationNotificationEvent | null {
  const checks = latestCheckRunsByCommand(run.checkRuns ?? []);
  const review = run.review;
  if (review?.verdict === "rework" || review?.blockers?.some((item) => item.trim()) || checks.some(isCheckFailed)) {
    return "blocked";
  }

  const deliveryState = readDeliveryLifecycleState(run);
  if (deliveryState === "blocked") {
    return "blocked";
  }
  if (deliveryState === "in_progress") {
    return null;
  }
  if (deliveryState === "none" && run.executionKind === "git-code" && canOpenPr(run)) {
    return null;
  }

  const local = run.executionKind === "ops-local";
  const unverified = review?.unverified?.some((item) =>
    item.trim() && (local || item.trim() !== NO_CHECK_RUNS_UNVERIFIED_NOTE),
  );
  if (review?.verdict !== "approved" || (!local && checks.length === 0) || unverified) {
    return "needs_decision";
  }
  return "ready_for_acceptance";
}

function classifyRun(run: FactoryRun): ConversationNotificationEvent | null {
  if (isCanceled(run)) {
    return null;
  }
  if (isDone(run)) {
    return "completed";
  }
  if (run.status === "running") {
    return null;
  }
  if (run.status === "needs_input") {
    return "needs_decision";
  }
  if (run.status === "failed") {
    return "blocked";
  }
  if (run.status === "interrupted") {
    return isUserPaused(run) ? null : "blocked";
  }
  if (run.phase === "review" && run.status === "ready") {
    return classifyReviewReady(run);
  }
  return null;
}

export function conversationEvent(
  previous: FactoryRun | undefined,
  next: FactoryRun,
): ConversationNotificationEvent | null {
  const originAgentId = readOriginAgentId(next);
  if (!originAgentId) {
    return null;
  }
  const previousSameOrigin =
    previous !== undefined && previous.id === next.id && readOriginAgentId(previous) === originAgentId
      ? previous
      : undefined;

  const nextEvent = classifyRun(next);
  if (nextEvent === null) {
    return null;
  }
  const previousEvent = previousSameOrigin ? classifyRun(previousSameOrigin) : null;
  if (previousEvent === nextEvent) {
    return null;
  }
  return nextEvent;
}
