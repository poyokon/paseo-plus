export type PrCiStatusResult = {
  state: "passed" | "pending" | "failed";
  passedCount: number;
  failedChecks: string[];
  pendingChecks: string[];
  summary: string;
};

const GITHUB_FAILED_CONCLUSIONS = new Set([
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
]);
const GITHUB_FAILED_STATES = new Set(["FAILURE", "ERROR"]);
const GITHUB_PENDING_STATUSES = new Set([
  "QUEUED",
  "IN_PROGRESS",
  "PENDING",
  "WAITING",
  "EXPECTED",
  "REQUESTED",
]);
const GITHUB_PENDING_STATES = new Set(["PENDING", "EXPECTED"]);
const GITHUB_PASSED_CONCLUSIONS = new Set(["SUCCESS"]);
const GITHUB_NON_BLOCKING_CONCLUSIONS = new Set(["NEUTRAL", "SKIPPED"]);

const GITEA_HEADER_LINE_RE =
  /^(?:name|check|context|job|status|state)(?:\s+(?:status|state|result|conclusion|url|description|duration|target|details))+$/i;
const GITEA_SEPARATOR_LINE_RE = /^[-=_|+:\s]+$/;
const GITEA_NO_CHECKS_RE =
  /^(?:no\s+(?:ci\s+)?checks?(?:\s+(?:reported|found|configured|available|yet))?\.?|0\s+checks?(?:\s+found)?\.?)$/i;
const GITEA_FAILED_TOKENS = new Set([
  "fail",
  "failed",
  "failure",
  "error",
  "errored",
  "cancelled",
  "canceled",
  "timed_out",
  "timed-out",
  "timeout",
  "aborted",
  "action_required",
  "startup_failure",
]);
const GITEA_PENDING_TOKENS = new Set([
  "pending",
  "running",
  "queued",
  "waiting",
  "in_progress",
  "in-progress",
  "expected",
  "requested",
  "starting",
]);
const GITEA_PASSED_TOKENS = new Set(["pass", "passed", "success", "succeeded"]);

function normalizeStatusToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^[^a-z0-9_-]+|[^a-z0-9_-]+$/g, "");
}

type CheckStatus = "failed" | "pending" | "passed" | "ignored";

function classifyStatusTokens(tokens: readonly string[]): CheckStatus | null {
  let ignored = false;
  let sawPending = false;
  let sawPassed = false;
  for (const token of tokens) {
    if (token === "skipped" || token === "neutral") ignored = true;
    if (GITEA_FAILED_TOKENS.has(token)) return "failed";
    if (GITEA_PENDING_TOKENS.has(token)) sawPending = true;
    else if (GITEA_PASSED_TOKENS.has(token)) sawPassed = true;
  }
  if (sawPending) return "pending";
  if (sawPassed) return "passed";
  return ignored ? "ignored" : null;
}

function classifyGiteaCheckLine(line: string): "header" | "no_checks" | CheckStatus | "unknown" {
  if (GITEA_SEPARATOR_LINE_RE.test(line) || GITEA_HEADER_LINE_RE.test(line)) {
    return "header";
  }
  if (GITEA_NO_CHECKS_RE.test(line)) {
    return "no_checks";
  }

  const wideColumns = line
    .split(/\t+|\s{2,}/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (wideColumns.length >= 2) {
    const trailingTokens = wideColumns
      .slice(1)
      .filter((col) => !/^https?:\/\//i.test(col))
      .map(normalizeStatusToken);
    const trailingMatch = classifyStatusTokens(trailingTokens);
    if (trailingMatch) return trailingMatch;
    const leadingMatch = classifyStatusTokens([normalizeStatusToken(wideColumns[0])]);
    if (leadingMatch) return leadingMatch;
    return "unknown";
  }

  const words = line.split(/\s+/).filter(Boolean);
  if (words.length === 2 || (words.length === 3 && /^https?:\/\//i.test(words[2]))) {
    const trailingMatch = classifyStatusTokens([normalizeStatusToken(words[1])]);
    if (trailingMatch) return trailingMatch;
    const leadingMatch = classifyStatusTokens([normalizeStatusToken(words[0])]);
    if (leadingMatch) return leadingMatch;
    return "unknown";
  }

  if (words.length === 1) {
    const singleToken = normalizeStatusToken(words[0]);
    if (GITEA_FAILED_TOKENS.has(singleToken)) return "failed";
    if (GITEA_PENDING_TOKENS.has(singleToken)) return "pending";
  }
  return "unknown";
}

function parseGiteaCiOutput(stdout: string): {
  passedCount: number;
  failedChecks: string[];
  pendingChecks: string[];
  unknownChecks: string[];
} {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const failedChecks: string[] = [];
  const pendingChecks: string[] = [];
  const unknownChecks: string[] = [];
  let passedCount = 0;

  for (const line of lines) {
    const kind = classifyGiteaCheckLine(line);
    if (kind === "header" || kind === "no_checks" || kind === "ignored") continue;
    if (kind === "failed") {
      failedChecks.push(line.slice(0, 80));
    } else if (kind === "pending") {
      pendingChecks.push(line.slice(0, 80));
    } else if (kind === "passed") {
      passedCount += 1;
    } else {
      unknownChecks.push(line.slice(0, 80));
    }
  }

  return { passedCount, failedChecks, pendingChecks, unknownChecks };
}

export function evaluateGitHubStatusCheckRollup(items: unknown): PrCiStatusResult {
  if (!Array.isArray(items)) {
    throw new Error("GitHub PR CI 状态缺少有效的 statusCheckRollup 检查列表");
  }
  if (items.length === 0) {
    return {
      state: "pending",
      passedCount: 0,
      failedChecks: [],
      pendingChecks: [],
      summary: "暂未获取到 GitHub CI 检查项，等待上报",
    };
  }
  const failedChecks: string[] = [];
  const pendingChecks: string[] = [];
  const unknownChecks: string[] = [];
  let passedCount = 0;
  for (const rawItem of items) {
    if (typeof rawItem !== "object" || rawItem === null || Array.isArray(rawItem)) {
      throw new Error("GitHub PR CI 状态包含无效检查项");
    }
    const item = rawItem as {
      name?: unknown;
      context?: unknown;
      status?: unknown;
      state?: unknown;
      conclusion?: unknown;
    };
    const name =
      (typeof item.name === "string" && item.name.trim()) ||
      (typeof item.context === "string" && item.context.trim()) ||
      "check";
    const conclusion = typeof item.conclusion === "string" ? item.conclusion.trim().toUpperCase() : "";
    const status = typeof item.status === "string" ? item.status.trim().toUpperCase() : "";
    const state = typeof item.state === "string" ? item.state.trim().toUpperCase() : "";
    if (GITHUB_FAILED_CONCLUSIONS.has(conclusion) || GITHUB_FAILED_STATES.has(state)) {
      failedChecks.push(name);
    } else if (GITHUB_PENDING_STATUSES.has(status) || (!conclusion && GITHUB_PENDING_STATES.has(state))) {
      pendingChecks.push(name);
    } else if (
      (GITHUB_PASSED_CONCLUSIONS.has(conclusion) && (!status || status === "COMPLETED")) ||
      (!conclusion && !status && state === "SUCCESS")
    ) {
      passedCount += 1;
    } else if (GITHUB_NON_BLOCKING_CONCLUSIONS.has(conclusion) && (!status || status === "COMPLETED")) {
      continue;
    } else {
      unknownChecks.push(name);
    }
  }
  if (failedChecks.length > 0) {
    return {
      state: "failed",
      passedCount,
      failedChecks,
      pendingChecks: [...pendingChecks, ...unknownChecks],
      summary: `CI 失败（${failedChecks.join(", ")}）`,
    };
  }
  if (unknownChecks.length > 0) {
    return {
      state: "pending",
      passedCount,
      failedChecks,
      pendingChecks: [...pendingChecks, ...unknownChecks],
      summary: `CI 状态未确认（${unknownChecks.join(", ")}，不会自动合并）`,
    };
  }
  if (pendingChecks.length > 0) {
    return {
      state: "pending",
      passedCount,
      failedChecks,
      pendingChecks,
      summary: `CI 运行中（${pendingChecks.length} 项进行中）`,
    };
  }
  if (passedCount === 0) {
    return {
      state: "pending",
      passedCount: 0,
      failedChecks: [],
      pendingChecks: [],
      summary: "暂未获取到已通过的 GitHub CI 检查项，等待上报",
    };
  }
  return {
    state: "passed",
    passedCount,
    failedChecks,
    pendingChecks,
    summary: `CI 全部通过（${passedCount} 项）`,
  };
}

export function evaluateGiteaChecks(stdout: string, waiting = false): PrCiStatusResult {
  const { passedCount, failedChecks, pendingChecks, unknownChecks } = parseGiteaCiOutput(stdout);
  const result = { passedCount, failedChecks, pendingChecks: [...pendingChecks, ...unknownChecks] };
  if (failedChecks.length) {
    return { ...result, state: "failed", summary: `Gitea CI 失败（${failedChecks.length} 项）` };
  }
  if (unknownChecks.length) {
    return {
      ...result,
      state: "pending",
      summary: `Gitea CI 状态未确认（${unknownChecks.length} 项未知状态，不会自动合并）`,
    };
  }
  if (waiting || pendingChecks.length) {
    return {
      ...result,
      state: "pending",
      summary: pendingChecks.length
        ? `Gitea CI 运行中（${pendingChecks.length} 项）`
        : "Gitea CI 运行中（等待检查完成）",
    };
  }
  if (!passedCount) {
    return { ...result, state: "pending", summary: "暂未获取到 Gitea CI 成功检查项，等待上报" };
  }
  return { ...result, state: "passed", summary: `Gitea CI 通过（${passedCount} 项）` };
}
