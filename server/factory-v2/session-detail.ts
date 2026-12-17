import {
  FACTORY_V2_RUN_LABEL,
  FactoryV2SessionAgentStatusSchema,
  FactoryV2SessionEntryStatusSchema,
  type FactoryRunV2,
  type FactoryV2SessionAgentStatus,
  type FactoryV2SessionDetail,
  type FactoryV2SessionEntryStatus,
  type FactoryV2SessionStats,
  type FactoryV2SessionTimelineEntry,
  type FactoryV2Slot,
} from "../../shared/factory-v2";
import type { PaseoApi } from "./profiles";

const MAX_TITLE_CHARS = 140;
const MAX_ASSISTANT_DETAIL_CHARS = 2400;
const MAX_TOOL_DETAIL_CHARS = 1200;
const MAX_DIFF_DETAIL_CHARS = 1600;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function truncateText(value: string, maxChars: number): string {
  const normalized = value.replace(/\r\n/g, "\n").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function firstLine(value: string, maxChars = MAX_TITLE_CHARS): string {
  const line = value
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  if (!line) return "";
  return truncateText(line, maxChars);
}

function formatErrorValue(error: unknown): string | null {
  if (typeof error === "string") {
    const trimmed = error.trim();
    return trimmed ? truncateText(trimmed, MAX_TOOL_DETAIL_CHARS) : null;
  }
  if (isRecord(error)) {
    const msg = readString(error.message) ?? readString(error.error);
    if (msg) return truncateText(msg, MAX_TOOL_DETAIL_CHARS);
    try {
      return truncateText(JSON.stringify(error), MAX_TOOL_DETAIL_CHARS);
    } catch {
      return "调用失败";
    }
  }
  return null;
}

function safeJsonPreview(value: unknown, maxChars = 600): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? truncateText(trimmed, maxChars) : null;
  }
  try {
    const text = JSON.stringify(value);
    if (!text || text === "{}" || text === "[]") return null;
    return truncateText(text, maxChars);
  } catch {
    return null;
  }
}

function normalizeEntryStatus(value: unknown): FactoryV2SessionEntryStatus | null {
  const parsed = FactoryV2SessionEntryStatusSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function normalizeAgentStatus(value: unknown): FactoryV2SessionAgentStatus {
  const parsed = FactoryV2SessionAgentStatusSchema.safeParse(value);
  return parsed.success ? parsed.data : "unknown";
}

function mapToolCallItem(
  item: Record<string, unknown>,
  entryId: string,
  timestamp: string | null,
): { entry: FactoryV2SessionTimelineEntry; isShell: boolean; isFileEdit: boolean; isError: boolean } {
  const name = readString(item.name) ?? "tool";
  const status = normalizeEntryStatus(item.status);
  const errorText = formatErrorValue(item.error);
  const detail = isRecord(item.detail) ? item.detail : null;
  const detailType = detail ? readString(detail.type) : null;
  const isError = status === "failed" || Boolean(errorText);

  if (detail && detailType === "shell") {
    const command = readString(detail.command) ?? name;
    const output = readString(detail.output);
    const exitCode = typeof detail.exitCode === "number" && Number.isInteger(detail.exitCode)
      ? detail.exitCode
      : null;
    const bodyParts = [
      output ? truncateText(output, MAX_TOOL_DETAIL_CHARS) : null,
      errorText && errorText !== output ? `错误：${errorText}` : null,
    ].filter((part): part is string => Boolean(part));
    return {
      entry: {
        id: entryId,
        kind: "shell",
        title: truncateText(command, MAX_TITLE_CHARS),
        detail: bodyParts.length > 0 ? bodyParts.join("\n") : null,
        status,
        timestamp,
        filePath: null,
        exitCode,
      },
      isShell: true,
      isFileEdit: false,
      isError: isError || (exitCode !== null && exitCode !== 0),
    };
  }

  if (detail && detailType === "edit") {
    const filePath = readString(detail.filePath) ?? "(未知文件)";
    const diff = readString(detail.unifiedDiff);
    const body = diff
      ? truncateText(diff, MAX_DIFF_DETAIL_CHARS)
      : errorText ?? null;
    return {
      entry: {
        id: entryId,
        kind: "edit",
        title: truncateText(`编辑 ${filePath}`, MAX_TITLE_CHARS),
        detail: body,
        status,
        timestamp,
        filePath,
        exitCode: null,
      },
      isShell: false,
      isFileEdit: true,
      isError,
    };
  }

  if (detail && detailType === "write") {
    const filePath = readString(detail.filePath) ?? "(未知文件)";
    const content = readString(detail.content);
    return {
      entry: {
        id: entryId,
        kind: "write",
        title: truncateText(`写入 ${filePath}`, MAX_TITLE_CHARS),
        detail: errorText ?? (content ? truncateText(content, 600) : null),
        status,
        timestamp,
        filePath,
        exitCode: null,
      },
      isShell: false,
      isFileEdit: true,
      isError,
    };
  }

  if (detail && detailType === "read") {
    const filePath = readString(detail.filePath) ?? "(未知文件)";
    return {
      entry: {
        id: entryId,
        kind: "read",
        title: truncateText(`读取 ${filePath}`, MAX_TITLE_CHARS),
        detail: errorText,
        status,
        timestamp,
        filePath,
        exitCode: null,
      },
      isShell: false,
      isFileEdit: false,
      isError,
    };
  }

  if (detail && detailType === "search") {
    const query = readString(detail.query) ?? name;
    const files = Array.isArray(detail.filePaths)
      ? detail.filePaths.filter((fp): fp is string => typeof fp === "string" && fp.trim().length > 0)
      : [];
    const preview = files.length > 0
      ? files.slice(0, 8).join("\n")
      : typeof detail.numMatches === "number"
        ? `命中 ${detail.numMatches} 处`
        : null;
    return {
      entry: {
        id: entryId,
        kind: "search",
        title: truncateText(`搜索 ${query}`, MAX_TITLE_CHARS),
        detail: errorText ?? preview,
        status,
        timestamp,
        filePath: null,
        exitCode: null,
      },
      isShell: false,
      isFileEdit: false,
      isError,
    };
  }

  if (detail && detailType === "fetch") {
    const url = readString(detail.url) ?? name;
    const codeText = typeof detail.code === "number"
      ? `HTTP ${detail.code}${readString(detail.codeText) ? ` ${readString(detail.codeText)}` : ""}`
      : null;
    const resultText = readString(detail.result);
    const body = errorText ?? (resultText ? truncateText(resultText, 600) : codeText);
    return {
      entry: {
        id: entryId,
        kind: "tool",
        title: truncateText(`请求 ${url}`, MAX_TITLE_CHARS),
        detail: body,
        status,
        timestamp,
        filePath: null,
        exitCode: null,
      },
      isShell: false,
      isFileEdit: false,
      isError,
    };
  }

  if (detail && detailType === "sub_agent") {
    const subType = readString(detail.subAgentType);
    const desc = readString(detail.description);
    const title = [subType ? `子代理 ${subType}` : "子代理", desc].filter(Boolean).join("：") || name;
    const log = readString(detail.log);
    return {
      entry: {
        id: entryId,
        kind: "tool",
        title: truncateText(title, MAX_TITLE_CHARS),
        detail: errorText ?? (log ? truncateText(log, MAX_TOOL_DETAIL_CHARS) : null),
        status,
        timestamp,
        filePath: null,
        exitCode: null,
      },
      isShell: false,
      isFileEdit: false,
      isError,
    };
  }

  if (detail && (detailType === "plain_text" || detailType === "plan")) {
    const label = readString(detail.label) ?? name;
    const text = readString(detail.text);
    return {
      entry: {
        id: entryId,
        kind: "tool",
        title: truncateText(label, MAX_TITLE_CHARS),
        detail: errorText ?? (text ? truncateText(text, MAX_TOOL_DETAIL_CHARS) : null),
        status,
        timestamp,
        filePath: null,
        exitCode: null,
      },
      isShell: false,
      isFileEdit: false,
      isError,
    };
  }

  const inputPreview = detail ? safeJsonPreview(detail.input, 500) : null;
  const outputPreview = detail ? safeJsonPreview(detail.output, 600) : null;
  const fallbackBody = [
    inputPreview ? `入参：${inputPreview}` : null,
    outputPreview ? `结果：${outputPreview}` : null,
    errorText ? `错误：${errorText}` : null,
  ].filter((part): part is string => Boolean(part));

  return {
    entry: {
      id: entryId,
      kind: "tool",
      title: truncateText(name, MAX_TITLE_CHARS),
      detail: fallbackBody.length > 0 ? fallbackBody.join("\n") : null,
      status,
      timestamp,
      filePath: null,
      exitCode: null,
    },
    isShell: false,
    isFileEdit: false,
    isError,
  };
}

export function normalizeSessionTimelineEntries(rawEntries: unknown): {
  entries: FactoryV2SessionTimelineEntry[];
  stats: FactoryV2SessionStats;
} {
  const entries: FactoryV2SessionTimelineEntry[] = [];
  const stats: FactoryV2SessionStats = {
    totalEntries: 0,
    toolCalls: 0,
    shellCommands: 0,
    fileEdits: 0,
    assistantMessages: 0,
    errors: 0,
  };

  if (!Array.isArray(rawEntries)) {
    return { entries, stats };
  }

  for (let index = 0; index < rawEntries.length; index += 1) {
    const raw = rawEntries[index];
    if (!isRecord(raw)) continue;
    const item = isRecord(raw.item) ? raw.item : raw;
    const itemType = readString(item.type);
    if (!itemType) continue;

    const timestamp = readString(raw.timestamp) ?? readString(item.timestamp);
    const seq = typeof raw.seqStart === "number" ? raw.seqStart : index;
    const entryId =
      readString(item.callId) ??
      readString(item.messageId) ??
      readString(item.id) ??
      `tl-${seq}-${index}`;

    if (itemType === "user_message") {
      const text = readString(item.text);
      if (!text) continue;
      const title = firstLine(text, MAX_TITLE_CHARS) || "指令";
      const full = truncateText(text, MAX_TOOL_DETAIL_CHARS);
      entries.push({
        id: entryId,
        kind: "user",
        title,
        detail: full !== title ? full : null,
        status: null,
        timestamp,
        filePath: null,
        exitCode: null,
      });
      continue;
    }

    if (itemType === "assistant_message") {
      const text = readString(item.text);
      if (!text) continue;
      const title = firstLine(text, MAX_TITLE_CHARS) || "AI 回复";
      const full = truncateText(text, MAX_ASSISTANT_DETAIL_CHARS);
      stats.assistantMessages += 1;
      entries.push({
        id: entryId,
        kind: "assistant",
        title,
        detail: full,
        status: null,
        timestamp,
        filePath: null,
        exitCode: null,
      });
      continue;
    }

    if (itemType === "tool_call") {
      const mapped = mapToolCallItem(item, entryId, timestamp);
      stats.toolCalls += 1;
      if (mapped.isShell) stats.shellCommands += 1;
      if (mapped.isFileEdit) stats.fileEdits += 1;
      if (mapped.isError) stats.errors += 1;
      entries.push(mapped.entry);
      continue;
    }

    if (itemType === "todo" && Array.isArray(item.items)) {
      const todoItems = item.items
        .filter(isRecord)
        .map((todo) => ({
          text: readString(todo.text) ?? "",
          completed: Boolean(todo.completed) || todo.status === "completed",
          inProgress: todo.status === "in_progress",
        }))
        .filter((todo) => todo.text.length > 0);
      if (todoItems.length === 0) continue;
      const completedCount = todoItems.filter((todo) => todo.completed).length;
      const detail = todoItems
        .slice(0, 12)
        .map((todo) => `${todo.completed ? "✓" : todo.inProgress ? "●" : "○"} ${todo.text}`)
        .join("\n");
      entries.push({
        id: entryId,
        kind: "todo",
        title: `执行清单（${completedCount}/${todoItems.length}）`,
        detail,
        status: completedCount === todoItems.length ? "completed" : "running",
        timestamp,
        filePath: null,
        exitCode: null,
      });
      continue;
    }

    if (itemType === "error") {
      const message = readString(item.message);
      if (!message) continue;
      stats.errors += 1;
      entries.push({
        id: entryId,
        kind: "error",
        title: firstLine(message, MAX_TITLE_CHARS) || "执行错误",
        detail: truncateText(message, MAX_TOOL_DETAIL_CHARS),
        status: "failed",
        timestamp,
        filePath: null,
        exitCode: null,
      });
      continue;
    }

    if (itemType === "notification") {
      const message = readString(item.message);
      if (!message) continue;
      const level = readString(item.level);
      if (level === "error") stats.errors += 1;
      entries.push({
        id: entryId,
        kind: "notice",
        title: level === "error" ? "错误通知" : level === "warning" ? "警告" : "状态提示",
        detail: truncateText(message, MAX_TOOL_DETAIL_CHARS),
        status: level === "error" ? "failed" : null,
        timestamp,
        filePath: null,
        exitCode: null,
      });
    }
  }

  stats.totalEntries = entries.length;
  return { entries, stats };
}

export function resolveRunSessionSlot(run: FactoryRunV2, agentId: string): FactoryV2Slot | null {
  if (run.slotAgentIds?.planner === agentId) return "planner";
  if (run.slotAgentIds?.builder === agentId) return "builder";
  if (run.slotAgentIds?.reviewer === agentId) return "reviewer";
  if (run.activeAgentId === agentId && run.activeSlot) return run.activeSlot;
  return null;
}

export function isDirectRunAgent(run: FactoryRunV2, agentId: string): boolean {
  if (run.activeAgentId === agentId || run.leadAgentId === agentId) return true;
  if (!run.slotAgentIds) return false;
  return Object.values(run.slotAgentIds).some((id) => id === agentId);
}

function readAgentError(agent: unknown): string | null {
  if (!isRecord(agent)) return null;
  return formatErrorValue(agent.lastError);
}

export async function fetchRunSessionDetail(
  run: FactoryRunV2,
  agentId: string,
  paseo: PaseoApi,
  limit = 80,
): Promise<FactoryV2SessionDetail> {
  const slot = resolveRunSessionSlot(run, agentId);
  const direct = isDirectRunAgent(run, agentId);
  const handle = paseo.agents.ref(agentId);

  let agentSnapshot: Record<string, unknown> | null = null;
  if (!direct) {
    let refreshed: unknown = null;
    try {
      refreshed = await handle.refresh();
    } catch {
      throw new Error("该会话不属于当前软件工厂任务");
    }
    const candidate = isRecord(refreshed) && isRecord(refreshed.agent)
      ? refreshed.agent
      : isRecord(refreshed)
        ? refreshed
        : null;
    const workspaceId = candidate ? readString(candidate.workspaceId) : null;
    const labels = candidate && isRecord(candidate.labels) ? candidate.labels : null;
    const labeledRunId = labels ? readString(labels[FACTORY_V2_RUN_LABEL]) : null;
    if (workspaceId !== run.workspaceId && labeledRunId !== run.id) {
      throw new Error("该会话不属于当前软件工厂任务");
    }
    agentSnapshot = candidate;
  }

  try {
    const timelineResult = await handle.timeline.refetch({
      direction: "tail",
      limit,
    });
    const payload: Record<string, unknown> = isRecord(timelineResult) ? timelineResult : {};
    const snapshot = isRecord(payload.agent) ? payload.agent : agentSnapshot;
    const normalized = normalizeSessionTimelineEntries(payload.entries);
    const runtimeInfo = snapshot && isRecord(snapshot.runtimeInfo) ? snapshot.runtimeInfo : null;
    const model =
      (snapshot ? readString(snapshot.model) : null) ??
      (runtimeInfo ? readString(runtimeInfo.model) : null);

    return {
      runId: run.id,
      agentId,
      slot,
      title: snapshot ? readString(snapshot.title) : null,
      status: snapshot ? normalizeAgentStatus(snapshot.status) : "unknown",
      provider: snapshot ? readString(snapshot.provider) : null,
      model,
      updatedAt: snapshot ? readString(snapshot.updatedAt) : null,
      lastActivityAt: snapshot ? readString(snapshot.lastActivityAt) : null,
      requiresAttention: Boolean(snapshot?.requiresAttention),
      attentionReason: snapshot ? readString(snapshot.attentionReason) : null,
      lastError: readAgentError(snapshot),
      hasOlder: Boolean(payload.hasOlder),
      stats: normalized.stats,
      entries: normalized.entries,
      error: readString(payload.error),
    };
  } catch (error) {
    const message = error instanceof Error && error.message.trim().length > 0
      ? error.message.trim()
      : "暂时无法读取该会话时间线";
    return {
      runId: run.id,
      agentId,
      slot,
      title: agentSnapshot ? readString(agentSnapshot.title) : null,
      status: agentSnapshot ? normalizeAgentStatus(agentSnapshot.status) : "unknown",
      provider: agentSnapshot ? readString(agentSnapshot.provider) : null,
      model: agentSnapshot ? readString(agentSnapshot.model) : null,
      updatedAt: agentSnapshot ? readString(agentSnapshot.updatedAt) : null,
      lastActivityAt: agentSnapshot ? readString(agentSnapshot.lastActivityAt) : null,
      requiresAttention: Boolean(agentSnapshot?.requiresAttention),
      attentionReason: agentSnapshot ? readString(agentSnapshot.attentionReason) : null,
      lastError: readAgentError(agentSnapshot),
      hasOlder: false,
      stats: {
        totalEntries: 0,
        toolCalls: 0,
        shellCommands: 0,
        fileEdits: 0,
        assistantMessages: 0,
        errors: 0,
      },
      entries: [],
      error: message,
    };
  }
}
