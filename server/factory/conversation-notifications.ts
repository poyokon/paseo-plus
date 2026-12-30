import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { pluginDataFile, writeJsonAtomic } from "../data-dir";

export const CONVERSATION_NOTIFICATION_STATE_VERSION = 1 as const;
export const DEFAULT_CONVERSATION_NOTIFICATION_FILE = "factory-conversation-notifications.json";
export const DEFAULT_MAX_DELIVERED_HISTORY = 500;
export const DEFAULT_MAX_PENDING = 200;

const MAX_ERROR_LENGTH = 120;
const NOTIFICATION_TTL_MS = 60 * 60_000;
const NOTIFICATION_MAX_ATTEMPTS = 8;
const COMPLETION_NOTIFICATION_TTL_MS = 15 * 60_000;
const SAFE_IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export const CONVERSATION_NOTIFICATION_EVENTS = [
  "needs_decision",
  "ready_for_acceptance",
  "blocked",
  "completed",
] as const;

export const ConversationNotificationEventSchema = z.enum(CONVERSATION_NOTIFICATION_EVENTS);
export type ConversationNotificationEvent = z.infer<typeof ConversationNotificationEventSchema>;

export const CONVERSATION_NOTIFICATION_EVENT_LABELS: Record<ConversationNotificationEvent, string> = {
  needs_decision: "待决策",
  ready_for_acceptance: "待验收",
  blocked: "阻塞",
  completed: "完成",
};

export const CONVERSATION_NOTIFICATION_EVENT_SUMMARIES: Record<ConversationNotificationEvent, string> = {
  needs_decision: "任务需要你确认方案或做出决策，请查看软件工厂任务卡片。",
  ready_for_acceptance: "任务已完成自证与复核，等待你验收交付，请查看软件工厂任务卡片。",
  blocked: "任务执行受阻，需要人工介入处理，请查看软件工厂任务卡片。",
  completed: "任务已完成交付，请查看软件工厂任务卡片。",
};

const BOT_NOTIFICATION_SUMMARIES: Record<ConversationNotificationEvent, string> = {
  ...CONVERSATION_NOTIFICATION_EVENT_SUMMARIES,
  blocked: "任务执行受阻，请先查询当前状态，按 nextStep 核对原因和权限。",
  needs_decision: "请先查询当前状态，按 nextStep 核对缺口，仅对需要用户决定的事项请示。",
};

export function autonomousNotification(input: ConversationNotificationItem | string, allowedActions: readonly string[]): string {
  const message = typeof input === "string" ? input : formatConversationNotificationMessage(input, "bot");
  const internal = allowedActions.filter((action) => action.startsWith("factory_"));
  const footer = `已授权内部动作：${internal.join("、") || "无"}。启动任务仅限 stopAt=preview，且禁止 autoMergePr。禁止创建 PR、推送、合并、发布到 Staging、验收、归档及其他外部或不可逆操作。`;
  return message.endsWith(CONVERSATION_NOTIFICATION_REPORT_ONLY_FOOTER)
    ? message.slice(0, -CONVERSATION_NOTIFICATION_REPORT_ONLY_FOOTER.length) + footer
    : `${message}\n注：${footer}`;
}

export const CONVERSATION_NOTIFICATION_REPORT_ONLY_FOOTER =
  "本消息仅供状态汇报，不是启动或控制指令。";

export const ConversationNotificationItemSchema = z.object({
  key: z.string().min(1),
  messageId: z.string().min(1),
  originAgentId: z.string().min(1),
  runId: z.string().min(1),
  revision: z.number().int().nonnegative(),
  event: ConversationNotificationEventSchema,
  message: z.string().min(1),
  createdAt: z.string().min(1),
  attempts: z.number().int().nonnegative(),
  lastAttemptAt: z.string().nullable(),
  lastError: z.string().nullable(),
});
export type ConversationNotificationItem = z.infer<typeof ConversationNotificationItemSchema>;

const PersistedPendingItemSchema = ConversationNotificationItemSchema.extend({
  message: z.string().optional(),
});

export const ConversationNotificationDeliveredRecordSchema = z.object({
  key: z.string().min(1),
  deliveredAt: z.string().min(1),
});
export type ConversationNotificationDeliveredRecord = z.infer<
  typeof ConversationNotificationDeliveredRecordSchema
>;

export const ConversationNotificationStateSchema = z.object({
  version: z.literal(CONVERSATION_NOTIFICATION_STATE_VERSION),
  pending: z.array(ConversationNotificationItemSchema),
  delivered: z.array(ConversationNotificationDeliveredRecordSchema),
});
export type ConversationNotificationState = z.infer<typeof ConversationNotificationStateSchema>;

export type ConversationNotificationKeyParts = {
  originAgentId: string;
  runId: string;
  revision: number;
  event: ConversationNotificationEvent;
};

export type ConversationNotificationInput = ConversationNotificationKeyParts;

export type ConversationNotificationStorage = {
  read: () => Promise<unknown>;
  write: (state: ConversationNotificationState) => Promise<void>;
};

export type ConversationNotificationOutcome = void | "deferred" | "expired" | { error: unknown };

export type ConversationNotificationSender = (
  item: ConversationNotificationItem,
) => Promise<void | "deferred" | "expired">;

export type ConversationNotificationQueueOptions = {
  storage: ConversationNotificationStorage;
  send: ConversationNotificationSender;
  sendCompletions?: (items: ConversationNotificationItem[]) => Promise<Map<string, ConversationNotificationOutcome>>;
  now?: () => string;
  maxDeliveredHistory?: number;
  maxPending?: number;
};

export type ConversationNotificationEnqueueOptions = {
  deliverNow?: boolean;
};

export type ConversationNotificationEnqueueResult =
  | {
      status: "sent";
      key: string;
      item: ConversationNotificationItem;
    }
  | {
      status: "queued";
      key: string;
      item: ConversationNotificationItem;
    }
  | {
      status: "expired";
      key: string;
      item: ConversationNotificationItem;
    }
  | {
      status: "failed";
      key: string;
      error: string;
      item: ConversationNotificationItem;
    }
  | {
      status: "deduplicated";
      reason: "already_delivered" | "already_pending";
      key: string;
      item: ConversationNotificationItem | null;
    };

export type ConversationNotificationFlushResult = {
  attempted: number;
  sent: number;
  failed: number;
  remaining: number;
  sentKeys: string[];
  failedKeys: string[];
};

export type ConversationNotificationStateLimits = {
  maxDeliveredHistory?: number;
  maxPending?: number;
};

const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const SECRET_FRAGMENT_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)|\b(?:proxy-)?authorization[ \t]*:[ \t]*(?:bearer|basic|token)[ \t]+[^\s"',;<>}`\]]+|\b(?:Bearer|Basic)[ \t]+[^\s"',;<>}`\]]+|\{\{\s*secret:[^}]+\}\}|\b(?:sk-(?:proj-|ant-)?[\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]{12,}|glpat-[\w-]{12,}|xox[baprs]-[\w-]{12,}|AKIA[A-Z0-9]{16}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/gi;
const SECRET_KV_RE =
  /(\b(?:[\w.-]*[_-])?(?:pass(?:word|wd|phrase)|pwd|api[_ -]?key|access[_ -]?token|auth[_ -]?token|client[_ -]?secret|secret[_ -]?key|cookie|token|secret)["']?[ \t]*[:=][ \t]*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}`\]]+)/gi;
const LOCAL_PATH_RE =
  /(?<![A-Za-z0-9._-])(?:\/(?:Users|Volumes|home)\/[^\s"'`,;)}\]，。；！？]+|[A-Za-z]:\\Users\\[^\s"'`,;)}\]，。；！？]+)/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizePositiveLimit(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    return fallback;
  }
  return value;
}

function validateSafeIdentifier(value: string, label: string): string {
  const trimmed = value.trim();
  if (!SAFE_IDENTIFIER_RE.test(trimmed)) {
    throw new Error(`${label} 无效：必须为安全标识符`);
  }
  return trimmed;
}

function validateRevision(revision: number): number {
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw new Error("revision 无效：必须为非负安全整数");
  }
  return revision;
}

function sanitizeFailureReason(error: unknown): string {
  const raw =
    error instanceof Error && error.message.trim().length > 0 ? error.message : String(error ?? "");
  const firstLine = raw
    .replace(ANSI_ESCAPE_RE, "")
    .replace(SECRET_FRAGMENT_RE, "[REDACTED]")
    .replace(SECRET_KV_RE, "$1[REDACTED]")
    .replace(LOCAL_PATH_RE, "[PATH]")
    .split(/\r?\n/)
    .map((line) => line.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim())
    .find((line) => line.length > 0 && !/^\s*at\s+/.test(line));

  if (!firstLine) return "发送失败";
  if (firstLine.length <= MAX_ERROR_LENGTH) return firstLine;
  return `${firstLine.slice(0, MAX_ERROR_LENGTH - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…`;
}

export function isConversationNotificationEvent(value: unknown): value is ConversationNotificationEvent {
  return ConversationNotificationEventSchema.safeParse(value).success;
}

export function isExpiredCompletionNotification(item: ConversationNotificationItem, now: string): boolean {
  return item.event === "completed" &&
    Date.parse(now) - Date.parse(item.createdAt) >= COMPLETION_NOTIFICATION_TTL_MS;
}

export function buildConversationNotificationKey(parts: ConversationNotificationKeyParts): string {
  const originAgentId = validateSafeIdentifier(parts.originAgentId, "originAgentId");
  const runId = validateSafeIdentifier(parts.runId, "runId");
  const revision = validateRevision(parts.revision);
  const event = ConversationNotificationEventSchema.parse(parts.event);
  return `${encodeURIComponent(originAgentId)}:${encodeURIComponent(runId)}:${revision}:${event}`;
}

export function buildConversationNotificationMessageId(key: string): string {
  const digest = createHash("sha256")
    .update(`paseo-factory-conversation-notification:${key}`)
    .digest();
  const bytes = Uint8Array.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function formatConversationNotificationMessage(
  input: Pick<ConversationNotificationKeyParts, "runId" | "revision" | "event">,
  recipient: "report" | "bot" = "report",
): string {
  const runId = validateSafeIdentifier(input.runId, "runId");
  const revision = validateRevision(input.revision);
  const event = ConversationNotificationEventSchema.parse(input.event);
  const eventLabel = CONVERSATION_NOTIFICATION_EVENT_LABELS[event];
  const summary = (recipient === "bot" ? BOT_NOTIFICATION_SUMMARIES : CONVERSATION_NOTIFICATION_EVENT_SUMMARIES)[event];
  return `[软件工厂｜${eventLabel}] runId=${runId} (v${revision})\n说明：${summary}\n注：${CONVERSATION_NOTIFICATION_REPORT_ONLY_FOOTER}`;
}

export function createEmptyConversationNotificationState(): ConversationNotificationState {
  return {
    version: CONVERSATION_NOTIFICATION_STATE_VERSION,
    pending: [],
    delivered: [],
  };
}

export function normalizeConversationNotificationState(
  raw: unknown,
  limits?: ConversationNotificationStateLimits,
): ConversationNotificationState {
  const maxDeliveredHistory = normalizePositiveLimit(
    limits?.maxDeliveredHistory,
    DEFAULT_MAX_DELIVERED_HISTORY,
  );
  const maxPending = normalizePositiveLimit(limits?.maxPending, DEFAULT_MAX_PENDING);

  if (!isRecord(raw) || raw.version !== CONVERSATION_NOTIFICATION_STATE_VERSION) {
    return createEmptyConversationNotificationState();
  }

  const delivered: ConversationNotificationDeliveredRecord[] = [];
  const deliveredKeys = new Set<string>();
  if (Array.isArray(raw.delivered)) {
    for (const entry of raw.delivered) {
      const parsed = ConversationNotificationDeliveredRecordSchema.safeParse(entry);
      if (!parsed.success || deliveredKeys.has(parsed.data.key)) continue;
      deliveredKeys.add(parsed.data.key);
      delivered.push(parsed.data);
    }
  }
  const boundedDelivered =
    delivered.length > maxDeliveredHistory ? delivered.slice(-maxDeliveredHistory) : delivered;
  const activeDeliveredKeys = new Set(boundedDelivered.map((record) => record.key));

  const pending: ConversationNotificationItem[] = [];
  const pendingKeys = new Set<string>();
  if (Array.isArray(raw.pending)) {
    for (const entry of raw.pending) {
      const parsed = PersistedPendingItemSchema.safeParse(entry);
      if (!parsed.success) continue;
      let canonicalKey: string;
      let originAgentId: string;
      let runId: string;
      try {
        originAgentId = validateSafeIdentifier(parsed.data.originAgentId, "originAgentId");
        runId = validateSafeIdentifier(parsed.data.runId, "runId");
        canonicalKey = buildConversationNotificationKey({
          originAgentId,
          runId,
          revision: parsed.data.revision,
          event: parsed.data.event,
        });
      } catch {
        continue;
      }
      if (activeDeliveredKeys.has(canonicalKey) || pendingKeys.has(canonicalKey)) continue;
      pendingKeys.add(canonicalKey);
      pending.push({
        key: canonicalKey,
        messageId: buildConversationNotificationMessageId(canonicalKey),
        originAgentId,
        runId,
        revision: parsed.data.revision,
        event: parsed.data.event,
        message: formatConversationNotificationMessage({
          runId,
          revision: parsed.data.revision,
          event: parsed.data.event,
        }),
        createdAt: parsed.data.createdAt,
        attempts: parsed.data.attempts,
        lastAttemptAt: parsed.data.lastAttemptAt,
        lastError: parsed.data.lastError ? sanitizeFailureReason(parsed.data.lastError) : null,
      });
    }
  }
  const latest = new Map<string, ConversationNotificationItem>();
  for (const item of pending) {
    const group = JSON.stringify([item.originAgentId, item.runId]);
    const current = latest.get(group);
    if (current && current.revision >= item.revision) continue;
    latest.delete(group);
    latest.set(group, item);
  }
  const boundedPending = [...latest.values()].slice(-maxPending);

  return {
    version: CONVERSATION_NOTIFICATION_STATE_VERSION,
    pending: boundedPending,
    delivered: boundedDelivered,
  };
}

export function createFileConversationNotificationStorage(
  filePath = pluginDataFile(DEFAULT_CONVERSATION_NOTIFICATION_FILE),
): ConversationNotificationStorage {
  return {
    async read(): Promise<unknown> {
      let raw: string;
      try {
        raw = await readFile(filePath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      try {
        return JSON.parse(raw);
      } catch {
        return null;
      }
    },
    async write(state: ConversationNotificationState): Promise<void> {
      await writeJsonAtomic(filePath, state);
    },
  };
}

export class ConversationNotificationQueue {
  private readonly storage: ConversationNotificationStorage;
  private readonly send: ConversationNotificationSender;
  private readonly sendCompletions: ConversationNotificationQueueOptions["sendCompletions"];
  private readonly now: () => string;
  private readonly maxDeliveredHistory: number;
  private readonly maxPending: number;

  private loaded = false;
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private dirty = false;
  private pending: ConversationNotificationItem[] = [];
  private delivered: ConversationNotificationDeliveredRecord[] = [];
  private deliveredKeys = new Set<string>();
  private serialChain: Promise<void> = Promise.resolve();
  private inFlightFlush: Promise<ConversationNotificationFlushResult> | null = null;

  constructor(options: ConversationNotificationQueueOptions) {
    this.storage = options.storage;
    this.send = options.send;
    this.sendCompletions = options.sendCompletions;
    this.now = options.now ?? (() => new Date().toISOString());
    this.maxDeliveredHistory = normalizePositiveLimit(
      options.maxDeliveredHistory,
      DEFAULT_MAX_DELIVERED_HISTORY,
    );
    this.maxPending = normalizePositiveLimit(options.maxPending, DEFAULT_MAX_PENDING);
  }

  async enqueue(
    input: ConversationNotificationInput,
    options?: ConversationNotificationEnqueueOptions,
  ): Promise<ConversationNotificationEnqueueResult> {
    if (this.closed) throw new Error("会话通知队列已关闭");
    this.inFlightFlush = null;
    return this.serialize(async () => {
      await this.ensureLoaded();

      const originAgentId = validateSafeIdentifier(input.originAgentId, "originAgentId");
      const runId = validateSafeIdentifier(input.runId, "runId");
      const revision = validateRevision(input.revision);
      const event = ConversationNotificationEventSchema.parse(input.event);
      const key = buildConversationNotificationKey({ originAgentId, runId, revision, event });

      if (this.deliveredKeys.has(key)) {
        return {
          status: "deduplicated",
          reason: "already_delivered",
          key,
          item: null,
        };
      }

      const sameRun = (entry: ConversationNotificationItem) =>
        entry.originAgentId === originAgentId && entry.runId === runId;
      const existingPending = this.pending.find((entry) => sameRun(entry) && entry.revision >= revision);
      if (existingPending) {
        return {
          status: "deduplicated",
          reason: "already_pending",
          key,
          item: structuredClone(existingPending),
        };
      }

      const item: ConversationNotificationItem = {
        key,
        messageId: buildConversationNotificationMessageId(key),
        originAgentId,
        runId,
        revision,
        event,
        message: formatConversationNotificationMessage({
          runId,
          revision,
          event,
        }),
        createdAt: this.now(),
        attempts: 0,
        lastAttemptAt: null,
        lastError: null,
      };

      const previousPending = this.pending;
      const previousDirty = this.dirty;
      this.pending = [...previousPending.filter((entry) => !sameRun(entry)), item];
      if (this.pending.length > this.maxPending) {
        this.pending = this.pending.slice(-this.maxPending);
      }

      try {
        await this.persistState();
      } catch (error) {
        this.pending = previousPending;
        this.dirty = previousDirty;
        throw error;
      }

      const shouldDeliver = options?.deliverNow !== false && !this.closed;
      if (!shouldDeliver) {
        return {
          status: "queued",
          key,
          item: structuredClone(item),
        };
      }

      const drain = await this.drainPendingOnce();

      const stillPending = this.pending.find((entry) => entry.key === key);
      if (stillPending) {
        if (stillPending.attempts === 0) {
          return {
            status: "queued",
            key,
            item: structuredClone(stillPending),
          };
        }
        return {
          status: "failed",
          key,
          error: stillPending.lastError ?? "发送失败",
          item: structuredClone(stillPending),
        };
      }

      const deliveredItem = drain.sentItems.get(key);
      if (!deliveredItem) {
        return { status: "expired", key, item: structuredClone(item) };
      }
      return {
        status: "sent",
        key,
        item: structuredClone(deliveredItem),
      };
    });
  }

  flush(afterCurrent = false): Promise<ConversationNotificationFlushResult> {
    if (!afterCurrent && this.inFlightFlush) {
      return this.inFlightFlush;
    }
    const flushPromise = this.serialize(async () => {
      await this.ensureLoaded();
      if (this.closed) {
        return {
          attempted: 0,
          sent: 0,
          failed: 0,
          remaining: this.pending.length,
          sentKeys: [],
          failedKeys: [],
        };
      }
      const drain = await this.drainPendingOnce();
      return drain.result;
    });
    this.inFlightFlush = flushPromise;
    const clearIfCurrent = () => {
      if (this.inFlightFlush === flushPromise) {
        this.inFlightFlush = null;
      }
    };
    flushPromise.then(clearIfCurrent, clearIfCurrent);
    return flushPromise;
  }

  recover(): Promise<ConversationNotificationFlushResult> {
    return this.flush();
  }

  async getState(): Promise<ConversationNotificationState> {
    return this.serialize(async () => {
      await this.ensureLoaded();
      return this.snapshotState();
    });
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = this.serialize(async () => {
      if (this.dirty) await this.persistState();
    });
    return this.closePromise;
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = this.serialChain.then(task, task);
    this.serialChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    const raw = await this.storage.read();
    const normalized = normalizeConversationNotificationState(raw, {
      maxDeliveredHistory: this.maxDeliveredHistory,
      maxPending: this.maxPending,
    });
    this.pending = normalized.pending;
    this.delivered = normalized.delivered;
    this.deliveredKeys = new Set(normalized.delivered.map((record) => record.key));
    this.loaded = true;
  }

  private snapshotState(): ConversationNotificationState {
    return structuredClone({
      version: CONVERSATION_NOTIFICATION_STATE_VERSION,
      pending: this.pending,
      delivered: this.delivered,
    });
  }

  private async persistState(): Promise<void> {
    this.dirty = true;
    await this.storage.write(this.snapshotState());
    this.dirty = false;
  }

  private async tryPersistState(): Promise<boolean> {
    try {
      await this.persistState();
      return true;
    } catch {
      return false;
    }
  }

  private recordDelivered(key: string, deliveredAt: string): void {
    if (this.deliveredKeys.has(key)) return;
    this.delivered.push({ key, deliveredAt });
    this.deliveredKeys.add(key);
    if (this.delivered.length > this.maxDeliveredHistory) {
      this.delivered = this.delivered.slice(-this.maxDeliveredHistory);
      this.deliveredKeys = new Set(this.delivered.map((record) => record.key));
    }
  }

  private async drainPendingOnce(): Promise<{
    result: ConversationNotificationFlushResult;
    sentItems: Map<string, ConversationNotificationItem>;
  }> {
    const batches: ConversationNotificationItem[][] = [];
    const completions = new Map<string, ConversationNotificationItem[]>();
    for (const item of this.pending) {
      if (this.sendCompletions && item.event === "completed") {
        const group = completions.get(item.originAgentId);
        if (group) {
          group.push(item);
          continue;
        }
        const first = [item];
        completions.set(item.originAgentId, first);
        batches.push(first);
      } else {
        batches.push([item]);
      }
    }

    const sentKeys: string[] = [];
    const failedKeys: string[] = [];
    const sentItems = new Map<string, ConversationNotificationItem>();
    let persistAttempted = false;

    for (const batch of batches) {
      if (this.closed) break;
      const attemptAt = this.now();
      const removed = new Set<string>();
      const attempts: ConversationNotificationItem[] = [];
      for (const item of batch) {
        const transient = item.event !== "completed";
        const expired = transient
          ? Date.parse(attemptAt) - Date.parse(item.createdAt) >= NOTIFICATION_TTL_MS ||
            item.attempts >= NOTIFICATION_MAX_ATTEMPTS
          : isExpiredCompletionNotification(item, attemptAt);
        if (this.deliveredKeys.has(item.key) || expired) {
          removed.add(item.key);
          continue;
        }
        const elapsed = item.lastAttemptAt ? Date.parse(attemptAt) - Date.parse(item.lastAttemptAt) : Infinity;
        if (transient && item.attempts > 1 && elapsed >= 0 && elapsed < Math.min(60_000, 1_000 * 2 ** (item.attempts - 1))) {
          continue;
        }
        attempts.push({ ...item, attempts: item.attempts + 1, lastAttemptAt: attemptAt });
      }

      let outcomes = new Map<string, ConversationNotificationOutcome>();
      if (attempts.length > 0) {
        try {
          const items = structuredClone(attempts);
          outcomes = this.sendCompletions && items.length > 1
            ? await this.sendCompletions(items)
            : new Map([[items[0].key, await this.send(items[0])]]);
        } catch (error) {
          outcomes = new Map(attempts.map(({ key }) => [key, { error }]));
        }
      }

      const failures = new Map<string, ConversationNotificationItem>();
      const sentBeforeBatch = sentKeys.length;
      const deliveredAt = this.now();
      for (const item of attempts) {
        if (!outcomes.has(item.key)) continue;
        const outcome = outcomes.get(item.key);
        if (outcome === "deferred") continue;
        if (outcome) {
          if (outcome === "expired") {
            removed.add(item.key);
          } else {
            if (item.event !== "completed" && item.attempts >= NOTIFICATION_MAX_ATTEMPTS) removed.add(item.key);
            else failures.set(item.key, { ...item, lastError: sanitizeFailureReason(outcome.error) });
            failedKeys.push(item.key);
          }
          continue;
        }
        removed.add(item.key);
        this.recordDelivered(item.key, deliveredAt);
        sentKeys.push(item.key);
        sentItems.set(item.key, item);
      }

      if (removed.size || failures.size) {
        this.pending = this.pending
          .filter(({ key }) => !removed.has(key))
          .map((item) => failures.get(item.key) ?? item);
        this.dirty = true;
        persistAttempted = false;
      }
      if (failures.size || sentKeys.length > sentBeforeBatch) {
        persistAttempted = true;
        await this.tryPersistState();
      }
    }

    if (this.dirty && !persistAttempted) {
      await this.tryPersistState();
    }

    return {
      result: {
        attempted: sentKeys.length + failedKeys.length,
        sent: sentKeys.length,
        failed: failedKeys.length,
        remaining: this.pending.length,
        sentKeys,
        failedKeys,
      },
      sentItems,
    };
  }
}
