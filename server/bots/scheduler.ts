import { assertHome, boundWorkspaceId, isWorkspacePermitted, readWorkspace, verifyBoundHome } from "./background";
import { randomUUID } from "node:crypto";
import { setTimeout, clearTimeout } from "node:timers";
import type { PluginHandlerContext, PluginNotifications, PluginTurnOutcome } from "@getpaseo/plugin/server";
import { nextBotCron } from "../../shared/bot-cron";
import { BOT_ID_METADATA_KEY, botBindingIssue, botScheduleSchema, botScheduleEditSchema, isExcludedBotSession, normalizeProviderId, safeBotMode, type BotRecord, type BotSchedule } from "../../shared/bots";
import { isSafeScheduledAgentMode, isUnattendedBotMode, resolveScheduledProviderModes } from "./provider";
import type { createBotAutonomy } from "./autonomy";
import { isBusyBotThread } from "./handoff";
import type { BotStore } from "./store";

type Paseo = PluginHandlerContext["paseo"];
type Status = NonNullable<BotSchedule["lastStatus"]>;
type Rule = Pick<BotSchedule, "cron" | "kind" | "intervalMs">;
export const BOT_SCHEDULE_MARKER = "[paseo-plus:bot-schedule]";
const MAX_TIMER_DELAY = 2_147_483_647;
type Timer = number | NodeJS.Timeout;
const defaultTimers = {
  setTimeout: (run: () => void, delay: number): Timer => setTimeout(run, delay),
  clearTimeout: (timer: Timer) => clearTimeout(timer),
};
const PENDING_TIMEOUT = 24 * 60 * 60_000;

function permitsScheduledTurn(
  bot: BotRecord,
  agent: Parameters<typeof isUnattendedBotMode>[0] & { id: string; provider?: string | null },
) {
  const mode = agent.currentModeId;
  const modes = agent.availableModes ?? [];
  if (!mode) {
    return !bot.runtime.modeId && !bot.threads.find(thread => thread.agentId === agent.id)?.modeId &&
      modes.every(item => item.id !== "full-access" && (item.isUnattended === false || safeBotMode([item]) === item.id));
  }
  const sameProvider = Boolean(agent.provider) &&
    normalizeProviderId(agent.provider!) === normalizeProviderId(bot.runtime.provider);
  if (sameProvider && mode === bot.runtime.modeId) return true;
  if (isUnattendedBotMode(agent)) return false;
  return modes.some(item => item.id === mode && item.isUnattended === false) || safeBotMode([{ id: mode }]) === mode;
}

export interface DispatchAuthorizedBotMessageInput {
  botId: string;
  agentId: string;
  prompt: string;
  paseo: Paseo;
  resolveBot: () => Promise<BotRecord | undefined>;
  autonomy?: ReturnType<typeof createBotAutonomy>;
  messageId?: string;
  signal?: AbortSignal;
  deadlineMs?: number;
  now?: () => number;
  verifyLease?: () => boolean;
  onBeforeSend?: () => void;
  requireNonUnattended?: boolean;
  authorizeUpstream?: () => Promise<"thread_gone" | "unauthorized" | undefined>;
}

export type DispatchAuthorizedBotMessageResult =
  | { status: "queued"; agentId: string; messageId: string }
  | { status: "skipped_no_agent"; reason?: "thread_gone" | "unauthorized" }
  | { status: "aborted" }
  | { status: "failed" };

export async function dispatchAuthorizedBotScheduledMessage(
  input: DispatchAuthorizedBotMessageInput,
): Promise<DispatchAuthorizedBotMessageResult> {
  const {
    botId,
    agentId,
    prompt,
    paseo,
    resolveBot,
    autonomy,
    signal,
    deadlineMs,
    verifyLease,
    onBeforeSend,
    requireNonUnattended,
  } = input;
  const clock = input.now ?? Date.now;
  const messageId = input.messageId ?? randomUUID();
  const isAborted = () =>
    Boolean(signal?.aborted) ||
    (deadlineMs !== undefined && clock() >= deadlineMs) ||
    (verifyLease !== undefined && !verifyLease());

  let marked = false;
  const send = async (handle: ReturnType<Paseo["agents"]["ref"]>): Promise<DispatchAuthorizedBotMessageResult> => {
    if (isAborted()) return { status: "aborted" };
    onBeforeSend?.();
    autonomy?.markAutomatedTurn(agentId, { botId, messageId, kind: "schedule" });
    marked = true;
    await handle.send(prompt, { activeTurnBehavior: "queue", messageId });
    return { status: "queued", agentId, messageId };
  };
  try {
    if (isAborted()) {
      return { status: "aborted" };
    }
    if (input.authorizeUpstream) {
      if (!requireNonUnattended || !autonomy) return { status: "skipped_no_agent", reason: "unauthorized" };
      const reason = await input.authorizeUpstream();
      if (reason) return { status: "skipped_no_agent", reason };
      return await send(paseo.agents.ref(agentId));
    }
    const bot = await resolveBot();
    if (isAborted()) {
      return { status: "aborted" };
    }
    if (!bot || bot.id !== botId) {
      return { status: "skipped_no_agent", reason: "unauthorized" };
    }
    const target = boundWorkspaceId(bot, agentId);
    if (!target) {
      return { status: "skipped_no_agent", reason: "thread_gone" };
    }
    const workspace = await readWorkspace(bot, target, paseo);
    if (isAborted()) {
      return { status: "aborted" };
    }
    if (!workspace) {
      return { status: "skipped_no_agent", reason: "unauthorized" };
    }
    try {
      assertHome(bot, workspace);
    } catch {
      return { status: "skipped_no_agent", reason: "unauthorized" };
    }
    const handle = paseo.agents.ref(agentId);
    let fallbackModes: Awaited<ReturnType<typeof resolveScheduledProviderModes>>["modes"];
    let prefetchedProvider: string | undefined;
    if (requireNonUnattended && bot.runtime.provider) {
      prefetchedProvider = normalizeProviderId(bot.runtime.provider);
      fallbackModes = (await resolveScheduledProviderModes(paseo, prefetchedProvider)).modes;
      if (isAborted()) {
        return { status: "aborted" };
      }
    }
    let latestWorkspace = await readWorkspace(bot, target, paseo);
    if (isAborted()) {
      return { status: "aborted" };
    }
    if (!latestWorkspace) {
      return { status: "skipped_no_agent", reason: "unauthorized" };
    }
    let agent = (await handle.refresh())?.agent;
    if (isAborted()) {
      return { status: "aborted" };
    }
    if (
      requireNonUnattended &&
      agent?.provider &&
      normalizeProviderId(agent.provider) !== prefetchedProvider
    ) {
      prefetchedProvider = normalizeProviderId(agent.provider);
      fallbackModes = (await resolveScheduledProviderModes(paseo, prefetchedProvider)).modes;
      if (isAborted()) {
        return { status: "aborted" };
      }
      latestWorkspace = await readWorkspace(bot, target, paseo);
      if (isAborted()) {
        return { status: "aborted" };
      }
      if (!latestWorkspace) {
        return { status: "skipped_no_agent", reason: "unauthorized" };
      }
      agent = (await handle.refresh())?.agent;
      if (isAborted()) {
        return { status: "aborted" };
      }
    }
    const latestBot = await resolveBot();
    if (isAborted()) {
      return { status: "aborted" };
    }
    if (!latestBot || latestBot.id !== botId) {
      return { status: "skipped_no_agent", reason: "unauthorized" };
    }
    const latestTarget = boundWorkspaceId(latestBot, agentId);
    if (!latestTarget) {
      return { status: "skipped_no_agent", reason: "thread_gone" };
    }
    try {
      assertHome(latestBot, latestWorkspace);
    } catch {
      return { status: "skipped_no_agent", reason: "unauthorized" };
    }
    const activeMatch =
      latestBot.activeAgentId === agentId ||
      latestBot.threads.some((thread) => thread.agentId === agentId && !thread.endedAt);
    if (
      !activeMatch ||
      !agent ||
      agent.id !== agentId ||
      agent.archivedAt ||
      agent.status === "closed"
    ) {
      return { status: "skipped_no_agent", reason: "thread_gone" };
    }
    if (
      latestTarget !== target ||
      !isWorkspacePermitted(latestBot, latestWorkspace) ||
      agent.workspaceId !== target ||
      agent.internal ||
      botBindingIssue(latestBot, agent) ||
      isExcludedBotSession(agent) ||
      !permitsScheduledTurn(latestBot, agent) ||
      (requireNonUnattended && !isSafeScheduledAgentMode(latestBot, agent, fallbackModes)) ||
      agent.metadata?.[BOT_ID_METADATA_KEY] !== botId
    ) {
      return { status: "skipped_no_agent", reason: "unauthorized" };
    }
    return await send(handle);
  } catch {
    if (marked) {
      autonomy?.clearAutomatedTurn(agentId, messageId);
    }
    return { status: "failed" };
  }
}

function nextTime(rule: Rule, now: number, anchor = now) {
  if (rule.kind === "cron") return new Date(nextBotCron(rule.cron!, now)!).toISOString();
  const interval = rule.intervalMs!;
  return new Date(anchor + (Math.floor((now - anchor) / interval) + 1) * interval).toISOString();
}

export function inBotQuietHours(hours: BotSchedule["quietHours"], now: number) {
  if (!hours || hours.start === hours.end) return false;
  const time = new Date(now).toISOString().slice(11, 16);
  return hours.start < hours.end ? time >= hours.start && time < hours.end
    : time >= hours.start || time < hours.end;
}

function findBot(bots: BotRecord[], id: string) {
  const bot = bots.find((bot) => bot.id === id);
  if (!bot) throw new Error("Bot 已不存在");
  return bot;
}

function findSchedule(bot: BotRecord, id: string) {
  const schedule = bot.schedules.find((schedule) => schedule.id === id);
  if (!schedule) throw new Error("巡检计划已不存在");
  return schedule;
}

export class BotScheduler {
  private snapshot: BotRecord[] = [];
  private paseo?: Paseo;
  private recoveryBefore = 0;
  private recovery?: Promise<void>;
  private timer?: Timer;
  private running?: Promise<void>;
  private disposed = false;
  private readonly unsubscribe: () => void;

  private readonly store: BotStore;
  private readonly autonomy: ReturnType<typeof createBotAutonomy>;
  private readonly notifications?: PluginNotifications;
  private readonly now: () => number;
  private readonly timers: typeof defaultTimers;

  constructor(
    store: BotStore,
    autonomy: ReturnType<typeof createBotAutonomy>,
    notifications?: PluginNotifications,
    now = Date.now,
    timers = defaultTimers,
  ) {
    this.store = store;
    this.autonomy = autonomy;
    this.notifications = notifications;
    this.now = now;
    this.timers = timers;
    this.unsubscribe = store.subscribe((bots) => this.refresh(bots));
  }

  observe(paseo: Paseo) {
    if (this.disposed) return Promise.resolve();
    if (this.recovery) return this.recovery;
    this.paseo = paseo;
    this.recoveryBefore = this.now();
    this.recovery = this.store.transaction((bots) => {
      if (this.disposed) return;
      for (const bot of bots) {
        for (const rule of bot.schedules) {
          const pending = rule.pendingRun;
          if (pending) this.autonomy.markAutomatedTurn(pending.agentId, { messageId: pending.messageId, botId: bot.id, kind: "schedule" });
        }
      }
      this.refresh(bots);
    }).catch(() => {
      this.recovery = undefined;
      console.warn("[bots] 无法恢复巡检计划");
    });
    return this.recovery;
  }

  private refresh(bots: BotRecord[]) {
    this.snapshot = bots;
    this.arm();
  }

  private arm(minDelay = 0) {
    if (this.timer) this.timers.clearTimeout(this.timer);
    this.timer = undefined;
    if (this.disposed || !this.paseo || this.running) return;
    let next = Infinity;
    for (const bot of this.snapshot) {
      for (const rule of bot.schedules) {
        if (rule.enabled) next = Math.min(next, rule.nextRunAt ? Date.parse(rule.nextRunAt) : this.now());
      }
    }
    if (!Number.isFinite(next)) return;
    const delay = Math.max(minDelay, Math.min(MAX_TIMER_DELAY, next - this.now()));
    this.timer = this.timers.setTimeout(() => {
      this.timer = undefined;
      void this.tick().catch(() => console.warn("[bots] 无法更新巡检计划"));
    }, delay);
    if (typeof this.timer === "object") this.timer.unref();
  }

  tick() {
    if (this.running) return this.running;
    if (!this.paseo || this.disposed) return Promise.resolve();
    let retryDelay = 0;
    this.running = this.runDue(this.paseo).catch((error: unknown) => {
      retryDelay = 60_000;
      throw error;
    }).finally(() => {
      this.running = undefined;
      this.arm(retryDelay);
    });
    return this.running;
  }

  private async runDue(paseo: Paseo) {
    const now = this.now();
    for (const bot of await this.store.read()) {
      for (const rule of bot.schedules) {
        if (this.disposed) return;
        if (!rule.enabled || (rule.nextRunAt && Date.parse(rule.nextRunAt) > now)) continue;
        await this.trigger(bot.id, rule.id, paseo, rule);
      }
    }
  }

  upsert(id: string, draft: Parameters<typeof botScheduleEditSchema.parse>[0]) {
    const input = botScheduleEditSchema.parse(draft);
    const intervalMs = input.kind === "interval" ? input.intervalMs : undefined;
    const cron = input.kind === "cron" ? input.cron : undefined;
    return this.store.transaction((bots) => {
      const bot = findBot(bots, id);
      const previous = input.id ? findSchedule(bot, input.id) : undefined;
      if (!previous && bot.schedules.length >= 100) throw new Error("此 Bot 已达到 100 个巡检计划上限");
      const now = this.now();
      const sameTiming = previous?.kind === input.kind && previous.intervalMs === intervalMs && previous.cron === cron;
      const schedule = botScheduleSchema.parse({
        ...previous, ...input, intervalMs, cron, id: previous?.id ?? randomUUID(), updatedAt: new Date(now).toISOString(),
        nextRunAt: input.enabled ? (sameTiming && previous.enabled && previous.nextRunAt || nextTime(input, now)) : null,
      });
      if (previous) bot.schedules[bot.schedules.indexOf(previous)] = schedule;
      else bot.schedules.push(schedule);
      return schedule;
    });
  }

  toggle(id: string, scheduleId: string, enabled: boolean) {
    return this.store.transaction((bots) => {
      const rule = findSchedule(findBot(bots, id), scheduleId);
      if (rule.enabled !== enabled) {
        const now = this.now();
        rule.enabled = enabled;
        rule.updatedAt = new Date(now).toISOString();
        rule.nextRunAt = enabled ? nextTime(rule, now) : null;
      }
      return rule;
    });
  }

  delete(id: string, scheduleId: string) {
    return this.store.transaction((bots) => {
      const bot = findBot(bots, id);
      const remaining = bot.schedules.filter((rule) => rule.id !== scheduleId);
      const deleted = remaining.length !== bot.schedules.length;
      bot.schedules = remaining;
      return { deleted };
    });
  }

  async runNow(id: string, scheduleId: string, paseo: Paseo, background = paseo) {
    this.observe(background);
    const result = await this.trigger(id, scheduleId, paseo);
    if (!result) throw new Error("巡检计划已停用或不存在");
    return result;
  }

  private async trigger(id: string, scheduleId: string, paseo: Paseo, due?: BotSchedule) {
    const claim = await this.store.transaction((bots) => {
      const bot = bots.find((entry) => entry.id === id);
      const rule = bot?.schedules.find((entry) => entry.id === scheduleId);
      if (this.disposed || !bot || !rule?.enabled ||
          (due && (rule.nextRunAt !== due.nextRunAt || rule.updatedAt !== due.updatedAt))) return;
      const now = this.now();
      const dueTime = rule.nextRunAt ? Date.parse(rule.nextRunAt) : null;
      if (due && dueTime !== null && dueTime > now) return;
      if (due) rule.nextRunAt = nextTime(rule, now, dueTime ?? now);
      function status(lastStatus: Status) {
        rule!.lastStatus = lastStatus;
        rule!.lastError = null;
        return { rule: rule! };
      }
      const pending = rule.pendingRun && now - Date.parse(rule.lastRunAt ?? "") < PENDING_TIMEOUT;
      if (due && dueTime === null) return { rule };
      if (pending) return { rule };
      delete rule.pendingRun;
      if (due && dueTime! < this.recoveryBefore && rule.missedPolicy === "skip") return status("skipped_missed");
      if (inBotQuietHours(rule.quietHours, now)) return status("skipped_quiet");
      if (!bot.activeAgentId) return status("skipped_unavailable");
      if (rule.skipIfBusy && bot.schedules.some((other) => other.pendingRun?.agentId === bot.activeAgentId &&
          now - Date.parse(other.lastRunAt ?? "") < PENDING_TIMEOUT)) return status("skipped_busy");

      const agentId = bot.activeAgentId;
      const messageId = randomUUID();
      const previousRunAt = rule.lastRunAt;
      rule.lastRunAt = new Date(now).toISOString();
      rule.lastStatus = "queued";
      rule.lastError = null;
      rule.pendingRun = { agentId, messageId };
      return { rule, dispatch: { agentId, messageId, previousRunAt, bot } };
    });
    if (!claim?.dispatch) return claim?.rule;
    const { agentId, messageId, previousRunAt } = claim.dispatch;
    const handle = paseo.agents.ref(agentId);
    let status: Status;
    try {
      const target = boundWorkspaceId(claim.dispatch.bot, agentId);
      const workspace = target ? await readWorkspace(claim.dispatch.bot, target, paseo) : null;
      const agent = (await handle.refresh())?.agent;
      const bot = await this.store.transaction(bots => bots.find(entry => entry.id === id));
      const current = bot?.schedules.find(rule => rule.id === scheduleId);
      if (bot && workspace) assertHome(bot, workspace);
      if (this.disposed || !current?.enabled || current.updatedAt !== claim.rule.updatedAt ||
          current.pendingRun?.messageId !== messageId || bot?.activeAgentId !== agentId || !workspace ||
          boundWorkspaceId(bot, agentId) !== target || !isWorkspacePermitted(bot, workspace) ||
          agent?.id !== agentId || agent.workspaceId !== target || agent.internal || agent.archivedAt ||
          agent.status === "closed" || botBindingIssue(bot, agent) || isExcludedBotSession(agent) ||
          !permitsScheduledTurn(bot, agent) ||
          agent.metadata?.[BOT_ID_METADATA_KEY] !== id) {
        status = "skipped_unavailable";
      } else if (inBotQuietHours(current.quietHours, this.now())) {
        status = "skipped_quiet";
      } else if (current.skipIfBusy && isBusyBotThread(agent)) {
        status = "skipped_busy";
      } else {
        this.autonomy.markAutomatedTurn(agentId, { botId: id, messageId, kind: "schedule" });
        await handle.send(
          `${BOT_SCHEDULE_MARKER}\n自动巡检轮次。仅做只读检查和汇报，不得 push、merge、创建 PR、部署、验收、归档或扩大权限。需要写操作时请请求用户确认。\n\n${current.prompt}`,
          { activeTurnBehavior: "queue", messageId },
        );
        return current;
      }
    } catch {
      this.autonomy.clearAutomatedTurn(agentId, messageId);
      status = "failed";
    }
    return await this.store.transaction((bots) => {
      const rule = bots.find((bot) => bot.id === id)?.schedules.find((rule) => rule.id === scheduleId);
      if (!rule || rule.pendingRun?.messageId !== messageId) return rule;
      delete rule.pendingRun;
      rule.lastStatus = status;
      rule.lastError = status === "failed" ? "无法发送巡检消息" : null;
      if (status !== "failed") rule.lastRunAt = previousRunAt;
      return rule;
    }) ?? claim.rule;
  }

  async finish(agentId: string, messageId: string, outcome: PluginTurnOutcome) {
    if (this.disposed) return;
    this.autonomy.clearAutomatedTurn(agentId, messageId);
    const result = await this.store.transaction((bots) => {
      for (const bot of bots) {
        const rule = bot.schedules.find(({ pendingRun }) => pendingRun?.agentId === agentId && pendingRun.messageId === messageId);
        if (!rule) continue;
        delete rule.pendingRun;
        rule.lastStatus = outcome.kind === "completed" ? "completed" : "failed";
        rule.lastError = outcome.kind === "failed" ? "巡检执行失败" : outcome.kind === "canceled" ? "巡检已取消" : null;
        return { notify: rule.notifyOnResult, completed: outcome.kind === "completed", bot };
      }
    });
    if (!this.disposed && result?.notify) {
      try {
        const { bot } = result;
        const target = boundWorkspaceId(bot, agentId);
        if (!target || !this.paseo) return;
        const { home } = await verifyBoundHome(this.store, bot, agentId, target, this.paseo);
        if (this.disposed) return;
        await this.notifications?.send({
          title: "Bot 巡检结果",
          body: result.completed ? "定时巡检已完成。" : "定时巡检未完成，请查看会话。",
          key: messageId,
          open: home ? { type: "screen", screenId: "bots", params: { hostId: home.hostId, botId: bot.id, chatId: agentId } }
            : { type: "agent", agentId },
        });
      } catch {
        return;
      }
    }
  }

  close() {
    this.disposed = true;
    this.unsubscribe();
    if (this.timer) this.timers.clearTimeout(this.timer);
    this.timer = undefined;
  }
}
