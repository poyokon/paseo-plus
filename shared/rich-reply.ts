import { defineSettings, type PluginTimelineItem, type PluginTimelineTransformResult } from "@getpaseo/plugin";
import { z } from "zod";
import { parseJsonWithRepair, repairMalformedJson, segmentMarkdownFences } from "./markdown-fence";
import {
  QUICK_CHOICES_BLOCK_KIND,
  QUICK_CHOICES_TEXT_KIND,
  QUICK_CHOICES_TIMELINE_VERSION,
  decisionTable,
  quickChoicesPhaseSchema,
  type QuickChoicesBlockData,
  type QuickChoicesPhase,
  type QuickChoicesTextData,
} from "./quick-choices";

export const RICH_REPLY_SETTINGS_ID = "rich-reply";

export const richReplySettingsSchema = z.object({
  autoInstructions: z.boolean().default(true),
});

export type RichReplySettingsValues = z.infer<typeof richReplySettingsSchema>;

export const DEFAULT_RICH_REPLY_SETTINGS: RichReplySettingsValues = {
  autoInstructions: true,
};

export const richReplySettings = defineSettings({
  id: RICH_REPLY_SETTINGS_ID,
  scope: "host",
  version: 1,
  schema: richReplySettingsSchema,
});

export const RICH_REPLY_BLOCK_KIND = "paseo-plus-reply-block";
export const RICH_REPLY_TIMELINE_VERSION = 1;

export const richReplyBlockDataSchema = z.object({
  code: z.string(),
  complete: z.boolean(),
  fenceIndex: z.number().int().min(0),
  messageId: z.string().optional(),
});
export type RichReplyBlockData = z.infer<typeof richReplyBlockDataSchema>;

export const richReplyPhaseSchema = quickChoicesPhaseSchema;
export type RichReplyPhase = QuickChoicesPhase;

export const RICH_REPLY_PROMPT_MARKER = "[paseo-plus:rich-reply]";

export const RICH_REPLY_SYSTEM_PROMPT = [
  RICH_REPLY_PROMPT_MARKER,
  "For long or multi-part replies, give the direct answer in ONE plain sentence, then put the remaining details in ONE ```reply fenced strict JSON block without repeating that sentence. Keep short replies as normal Markdown. For a brief decision, use ordinary prose plus ```choices without a ```reply card.",
  "Minimal default shape: {\"title\"?: string, \"summary\"?: string, \"sections\": [{\"title\": string, \"body\"?: string, \"items\"?: string[], \"collapsed\"?: boolean}]}.",
  "Optional fields (include ONLY when genuinely helpful; do not fill every field): \"status\" (short label), \"tone\" (\"neutral\"|\"info\"|\"success\"|\"warning\"|\"danger\"), \"metrics\" ([{\"label\": string, \"value\": string|number, \"tone\"?: tone}]), \"callouts\" ([{\"tone\"?: \"info\"|\"warning\"|\"danger\"|\"success\", \"title\"?: string, \"body\": string}]), \"footer\" (brief note).",
  "All sections are expanded by default. Set collapsed: true only for a very long secondary appendix. Use Markdown inside summary/body/items.",
  "When both blocks are useful, use ```reply for background, trade-offs, and detailed analysis. Put the selectable options only in the final ```choices block. Omit any footer that prompts the user to choose.",
].join("\n");

export type ReplyTone = "neutral" | "info" | "success" | "warning" | "danger";
export type ReplyCalloutTone = Exclude<ReplyTone, "neutral">;

export type NormalizedReplyMetric = {
  label: string;
  value: string;
  tone: ReplyTone;
};

export type NormalizedReplyCallout = {
  tone: ReplyCalloutTone;
  title?: string;
  body: string;
};

export type NormalizedReplySection = {
  id: string;
  title: string;
  badge?: string;
  tone: ReplyTone;
  collapsed: boolean;
  body?: string;
  items: string[];
};

export type NormalizedRichReplySpec = {
  title?: string;
  status?: string;
  tone: ReplyTone;
  summary?: string;
  metrics: NormalizedReplyMetric[];
  callouts: NormalizedReplyCallout[];
  sections: NormalizedReplySection[];
  footer?: string;
};

export type ParseRichReplyResult =
  | { ok: true; spec: NormalizedRichReplySpec }
  | { ok: false; reason: string };

export type RichReplySegment =
  | { kind: "text"; text: string; phase: QuickChoicesPhase }
  | { kind: "reply"; code: string; complete: boolean; fenceIndex: number }
  | { kind: "choices"; code: string; complete: boolean; fenceIndex: number };

const REPLY_TONES = new Set<string>(["neutral", "info", "success", "warning", "danger"]);
const CALLOUT_TONES = new Set<string>(["info", "success", "warning", "danger"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseOptionalText(
  value: unknown,
  field: string,
): { ok: true; value?: string } | { ok: false; reason: string } {
  if (value === undefined || value === null) return { ok: true };
  if (typeof value !== "string") return { ok: false, reason: `${field} must be a string` };
  const trimmed = value.trim();
  return trimmed.length > 0 ? { ok: true, value: trimmed } : { ok: true };
}

function parseRequiredText(
  value: unknown,
  field: string,
): { ok: true; value: string } | { ok: false; reason: string } {
  if (typeof value !== "string" || value.trim().length === 0) {
    return { ok: false, reason: `${field} must be a non-empty string` };
  }
  return { ok: true, value: value.trim() };
}

function parseMetricValue(
  value: unknown,
  field: string,
): { ok: true; value: string } | { ok: false; reason: string } {
  if (typeof value === "number" && Number.isFinite(value)) {
    return { ok: true, value: String(value) };
  }
  return parseRequiredText(value, field);
}

function parseOptionalTone(
  value: unknown,
  field: string,
): { ok: true; value: ReplyTone } | { ok: false; reason: string } {
  if (value === undefined || value === null) return { ok: true, value: "neutral" };
  if (typeof value === "string" && REPLY_TONES.has(value)) {
    return { ok: true, value: value as ReplyTone };
  }
  return { ok: false, reason: `${field} must be a valid tone` };
}

function parseOptionalCalloutTone(
  value: unknown,
  field: string,
): { ok: true; value: ReplyCalloutTone } | { ok: false; reason: string } {
  if (value === undefined || value === null) return { ok: true, value: "info" };
  if (typeof value === "string" && CALLOUT_TONES.has(value)) {
    return { ok: true, value: value as ReplyCalloutTone };
  }
  return { ok: false, reason: `${field} must be info, success, warning, or danger` };
}

function parseOptionalBoolean(
  value: unknown,
  fallback: boolean,
  field: string,
): { ok: true; value: boolean } | { ok: false; reason: string } {
  if (value === undefined || value === null) return { ok: true, value: fallback };
  if (typeof value !== "boolean") return { ok: false, reason: `${field} must be a boolean` };
  return { ok: true, value };
}

function normalizeMetrics(
  raw: unknown,
): { ok: true; metrics: NormalizedReplyMetric[] } | { ok: false; reason: string } {
  if (raw === undefined || raw === null) return { ok: true, metrics: [] };
  if (!Array.isArray(raw)) return { ok: false, reason: "metrics must be an array" };

  const metrics: NormalizedReplyMetric[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!isRecord(entry)) return { ok: false, reason: `metric ${i + 1} must be an object` };
    const labelRes = parseRequiredText(entry.label, `metric ${i + 1}.label`);
    if (!labelRes.ok) return labelRes;
    const valueRes = parseMetricValue(entry.value, `metric ${i + 1}.value`);
    if (!valueRes.ok) return valueRes;
    const toneRes = parseOptionalTone(entry.tone, `metric ${i + 1}.tone`);
    if (!toneRes.ok) return toneRes;
    metrics.push({ label: labelRes.value, value: valueRes.value, tone: toneRes.value });
  }
  return { ok: true, metrics };
}

function normalizeCallouts(
  raw: unknown,
): { ok: true; callouts: NormalizedReplyCallout[] } | { ok: false; reason: string } {
  if (raw === undefined || raw === null) return { ok: true, callouts: [] };
  if (!Array.isArray(raw)) return { ok: false, reason: "callouts must be an array" };

  const callouts: NormalizedReplyCallout[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!isRecord(entry)) return { ok: false, reason: `callout ${i + 1} must be an object` };
    const toneRes = parseOptionalCalloutTone(entry.tone, `callout ${i + 1}.tone`);
    if (!toneRes.ok) return toneRes;
    const titleRes = parseOptionalText(entry.title, `callout ${i + 1}.title`);
    if (!titleRes.ok) return titleRes;
    const bodyRes = parseRequiredText(entry.body, `callout ${i + 1}.body`);
    if (!bodyRes.ok) return bodyRes;
    callouts.push({
      tone: toneRes.value,
      ...(titleRes.value !== undefined ? { title: titleRes.value } : {}),
      body: bodyRes.value,
    });
  }
  return { ok: true, callouts };
}

function normalizeSections(
  raw: unknown,
): { ok: true; sections: NormalizedReplySection[] } | { ok: false; reason: string } {
  if (raw === undefined || raw === null) return { ok: true, sections: [] };
  if (!Array.isArray(raw)) return { ok: false, reason: "sections must be an array" };

  const sections: NormalizedReplySection[] = [];
  const usedIds = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!isRecord(entry)) return { ok: false, reason: `section ${i + 1} must be an object` };
    const idRes = parseOptionalText(entry.id, `section ${i + 1}.id`);
    if (!idRes.ok) return idRes;
    const titleRes = parseRequiredText(entry.title, `section ${i + 1}.title`);
    if (!titleRes.ok) return titleRes;
    const badgeRes = parseOptionalText(entry.badge, `section ${i + 1}.badge`);
    if (!badgeRes.ok) return badgeRes;
    const toneRes = parseOptionalTone(entry.tone, `section ${i + 1}.tone`);
    if (!toneRes.ok) return toneRes;
    const collapsedRes = parseOptionalBoolean(entry.collapsed, false, `section ${i + 1}.collapsed`);
    if (!collapsedRes.ok) return collapsedRes;
    const bodyRes = parseOptionalText(entry.body, `section ${i + 1}.body`);
    if (!bodyRes.ok) return bodyRes;

    const items: string[] = [];
    if (entry.items !== undefined && entry.items !== null) {
      if (!Array.isArray(entry.items)) {
        return { ok: false, reason: `section ${i + 1}.items must be an array` };
      }
      for (let j = 0; j < entry.items.length; j += 1) {
        const itemRes = parseRequiredText(entry.items[j], `section ${i + 1}.items[${j}]`);
        if (!itemRes.ok) return itemRes;
        items.push(itemRes.value);
      }
    }

    if (bodyRes.value === undefined && items.length === 0) {
      return { ok: false, reason: `section ${i + 1} must include body or items` };
    }

    let id = idRes.value ?? `s${i + 1}`;
    if (usedIds.has(id)) {
      let suffix = i + 1;
      while (usedIds.has(`s${suffix}`)) {
        suffix += 1;
      }
      id = `s${suffix}`;
    }
    usedIds.add(id);

    sections.push({
      id,
      title: titleRes.value,
      ...(badgeRes.value !== undefined ? { badge: badgeRes.value } : {}),
      tone: toneRes.value,
      collapsed: collapsedRes.value,
      ...(bodyRes.value !== undefined ? { body: bodyRes.value } : {}),
      items,
    });
  }
  return { ok: true, sections };
}

export function parseRichReplyBlock(code: string): ParseRichReplyResult {
  if (typeof code !== "string") {
    return { ok: false, reason: "reply block must be a string" };
  }
  const trimmed = code.replace(/^\uFEFF/, "").trim();
  if (!trimmed) {
    return { ok: false, reason: "empty reply block" };
  }

  let parsed: unknown;
  try {
    parsed = parseJsonWithRepair(trimmed);
  } catch {
    return { ok: false, reason: "invalid JSON" };
  }

  if (!isRecord(parsed)) {
    return { ok: false, reason: "reply payload must be a JSON object" };
  }

  const titleRes = parseOptionalText(parsed.title, "title");
  if (!titleRes.ok) return titleRes;
  const statusRes = parseOptionalText(parsed.status, "status");
  if (!statusRes.ok) return statusRes;
  const toneRes = parseOptionalTone(parsed.tone, "tone");
  if (!toneRes.ok) return toneRes;
  const summaryRes = parseOptionalText(parsed.summary, "summary");
  if (!summaryRes.ok) return summaryRes;
  const metricsRes = normalizeMetrics(parsed.metrics);
  if (!metricsRes.ok) return metricsRes;
  const calloutsRes = normalizeCallouts(parsed.callouts);
  if (!calloutsRes.ok) return calloutsRes;
  const sectionsRes = normalizeSections(parsed.sections);
  if (!sectionsRes.ok) return sectionsRes;
  const footerRes = parseOptionalText(parsed.footer, "footer");
  if (!footerRes.ok) return footerRes;

  const hasContent =
    summaryRes.value !== undefined ||
    metricsRes.metrics.length > 0 ||
    calloutsRes.callouts.length > 0 ||
    sectionsRes.sections.length > 0;
  if (!hasContent) {
    return { ok: false, reason: "reply payload must include summary, metrics, callouts, or sections" };
  }

  return {
    ok: true,
    spec: {
      ...(titleRes.value !== undefined ? { title: titleRes.value } : {}),
      ...(statusRes.value !== undefined ? { status: statusRes.value } : {}),
      tone: toneRes.value,
      ...(summaryRes.value !== undefined ? { summary: summaryRes.value } : {}),
      metrics: metricsRes.metrics,
      callouts: calloutsRes.callouts,
      sections: sectionsRes.sections,
      ...(footerRes.value !== undefined ? { footer: footerRes.value } : {}),
    },
  };
}

function normalizePartialRichReply(parsed: unknown): NormalizedRichReplySpec | null {
  if (!isRecord(parsed)) return null;
  const title = typeof parsed.title === "string" && parsed.title.trim().length > 0 ? parsed.title.trim() : undefined;
  const status = typeof parsed.status === "string" && parsed.status.trim().length > 0 ? parsed.status.trim() : undefined;
  const tone: ReplyTone =
    typeof parsed.tone === "string" && REPLY_TONES.has(parsed.tone) ? (parsed.tone as ReplyTone) : "neutral";
  const summary =
    typeof parsed.summary === "string" && parsed.summary.trim().length > 0 ? parsed.summary.trim() : undefined;
  const footer =
    typeof parsed.footer === "string" && parsed.footer.trim().length > 0 ? parsed.footer.trim() : undefined;

  const metrics: NormalizedReplyMetric[] = [];
  if (Array.isArray(parsed.metrics)) {
    for (const entry of parsed.metrics) {
      if (!isRecord(entry)) continue;
      const label = parseRequiredText(entry.label, "label");
      const value = parseMetricValue(entry.value, "value");
      if (!label.ok || !value.ok) continue;
      const mTone: ReplyTone =
        typeof entry.tone === "string" && REPLY_TONES.has(entry.tone) ? (entry.tone as ReplyTone) : "neutral";
      metrics.push({ label: label.value, value: value.value, tone: mTone });
    }
  }

  const callouts: NormalizedReplyCallout[] = [];
  if (Array.isArray(parsed.callouts)) {
    for (const entry of parsed.callouts) {
      if (!isRecord(entry)) continue;
      const body = parseRequiredText(entry.body, "body");
      if (!body.ok) continue;
      const cTone: ReplyCalloutTone =
        typeof entry.tone === "string" && CALLOUT_TONES.has(entry.tone)
          ? (entry.tone as ReplyCalloutTone)
          : "info";
      const cTitle =
        typeof entry.title === "string" && entry.title.trim().length > 0 ? entry.title.trim() : undefined;
      callouts.push({ tone: cTone, ...(cTitle !== undefined ? { title: cTitle } : {}), body: body.value });
    }
  }

  const sections: NormalizedReplySection[] = [];
  if (Array.isArray(parsed.sections)) {
    const usedIds = new Set<string>();
    for (let i = 0; i < parsed.sections.length; i += 1) {
      const entry = parsed.sections[i];
      if (!isRecord(entry)) continue;
      const sTitle = parseRequiredText(entry.title, "title");
      if (!sTitle.ok) continue;
      const sBody =
        typeof entry.body === "string" && entry.body.trim().length > 0 ? entry.body.trim() : undefined;
      const items: string[] = [];
      if (Array.isArray(entry.items)) {
        for (const rawItem of entry.items) {
          if (typeof rawItem === "string" && rawItem.trim().length > 0) {
            items.push(rawItem.trim());
          }
        }
      }
      if (sBody === undefined && items.length === 0) continue;
      const sTone: ReplyTone =
        typeof entry.tone === "string" && REPLY_TONES.has(entry.tone) ? (entry.tone as ReplyTone) : "neutral";
      const badge =
        typeof entry.badge === "string" && entry.badge.trim().length > 0 ? entry.badge.trim() : undefined;
      const collapsed = entry.collapsed === true;
      let id = typeof entry.id === "string" && entry.id.trim().length > 0 ? entry.id.trim() : `s${i + 1}`;
      if (usedIds.has(id)) {
        let suffix = i + 1;
        while (usedIds.has(`s${suffix}`)) suffix += 1;
        id = `s${suffix}`;
      }
      usedIds.add(id);
      sections.push({
        id,
        title: sTitle.value,
        ...(badge !== undefined ? { badge } : {}),
        tone: sTone,
        collapsed,
        ...(sBody !== undefined ? { body: sBody } : {}),
        items,
      });
    }
  }

  const hasContent =
    title !== undefined ||
    summary !== undefined ||
    metrics.length > 0 ||
    callouts.length > 0 ||
    sections.length > 0;
  if (!hasContent) return null;

  return {
    ...(title !== undefined ? { title } : {}),
    ...(status !== undefined ? { status } : {}),
    tone,
    ...(summary !== undefined ? { summary } : {}),
    metrics,
    callouts,
    sections,
    ...(footer !== undefined ? { footer } : {}),
  };
}

function collectStreamingJsonCandidates(trimmed: string): string[] {
  const candidates: string[] = [];
  const stack: Array<"}" | "]"> = [];
  const cuts: Array<{ end: number; closers: string }> = [];
  let inString = false;
  let escaped = false;
  let lastNonWsOutside = "";

  const pushCut = (end: number) => {
    const closers = [...stack].reverse().join("");
    cuts.push({ end, closers });
    if (cuts.length > 24) {
      cuts.shift();
    }
  };

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      stack.push("}");
      pushCut(i + 1);
      lastNonWsOutside = ch;
    } else if (ch === "[") {
      stack.push("]");
      pushCut(i + 1);
      lastNonWsOutside = ch;
    } else if (ch === "}" || ch === "]") {
      if (stack.length > 0 && stack[stack.length - 1] === ch) {
        stack.pop();
        pushCut(i + 1);
      }
      lastNonWsOutside = ch;
    } else if (ch === ",") {
      pushCut(i);
      lastNonWsOutside = ch;
    } else if (!/\s/.test(ch)) {
      lastNonWsOutside = ch;
    }
  }

  if (inString && stack.length > 0 && (lastNonWsOutside === ":" || stack[stack.length - 1] === "]")) {
    let prefix = trimmed;
    let trailingBackslashes = 0;
    while (trailingBackslashes < prefix.length && prefix[prefix.length - 1 - trailingBackslashes] === "\\") {
      trailingBackslashes += 1;
    }
    if (trailingBackslashes % 2 === 1) {
      prefix = prefix.slice(0, -1);
    }
    candidates.push(`${prefix}"${[...stack].reverse().join("")}`);
  } else if (!inString && stack.length > 0) {
    const noTrailingComma = trimmed.replace(/,\s*$/, "");
    if (!noTrailingComma.endsWith(":")) {
      candidates.push(`${noTrailingComma}${[...stack].reverse().join("")}`);
    }
  }

  for (let i = cuts.length - 1; i >= 0; i -= 1) {
    const cut = cuts[i]!;
    candidates.push(`${trimmed.slice(0, cut.end)}${cut.closers}`);
  }

  return candidates;
}

function tryParseStreamingCandidates(source: string): NormalizedRichReplySpec | null {
  for (const candidate of collectStreamingJsonCandidates(source)) {
    try {
      const parsed: unknown = parseJsonWithRepair(candidate);
      const normalized = normalizePartialRichReply(parsed);
      if (normalized) {
        return normalized;
      }
    } catch {
      continue;
    }
  }
  return null;
}

export function parseStreamingRichReplyBlock(code: string): ParseRichReplyResult {
  const strict = parseRichReplyBlock(code);
  if (strict.ok) return strict;
  if (typeof code !== "string") return strict;
  const trimmed = code.replace(/^\uFEFF/, "").trim();
  if (!trimmed.startsWith("{")) return strict;

  const direct = tryParseStreamingCandidates(trimmed);
  if (direct) {
    return { ok: true, spec: direct };
  }

  const repaired = repairMalformedJson(trimmed);
  if (repaired !== trimmed) {
    const recovered = tryParseStreamingCandidates(repaired);
    if (recovered) {
      return { ok: true, spec: recovered };
    }
  }

  return strict;
}

const FALLBACK_METADATA_KEYS = new Set(["id", "tone", "status", "badge", "collapsed"]);
const FALLBACK_UNAVAILABLE_TEXT = "结构化回复内容格式异常，未能完整渲染。";

function formatParsedJsonFallback(value: unknown): string {
  if (typeof value === "string") {
    return value.trim();
  }
  if (Array.isArray(value)) {
    const lines: string[] = [];
    for (const entry of value) {
      const formatted = formatParsedJsonFallback(entry);
      if (formatted) {
        lines.push(`- ${formatted.replace(/\n/g, "\n  ")}`);
      }
    }
    return lines.join("\n");
  }
  if (!isRecord(value)) {
    return "";
  }

  const parts: string[] = [];
  if (typeof value.title === "string" && value.title.trim().length > 0) {
    parts.push(`**${value.title.trim()}**`);
  }
  if (typeof value.summary === "string" && value.summary.trim().length > 0) {
    parts.push(value.summary.trim());
  }
  if (Array.isArray(value.metrics)) {
    const metricTokens: string[] = [];
    for (const entry of value.metrics) {
      if (!isRecord(entry)) continue;
      const label = typeof entry.label === "string" ? entry.label.trim() : "";
      const metricVal =
        typeof entry.value === "number" && Number.isFinite(entry.value)
          ? String(entry.value)
          : typeof entry.value === "string"
            ? entry.value.trim()
            : "";
      if (label && metricVal) {
        metricTokens.push(`${label} ${metricVal}`);
      }
    }
    if (metricTokens.length > 0) {
      parts.push(metricTokens.join(" · "));
    }
  }
  if (Array.isArray(value.callouts)) {
    for (const entry of value.callouts) {
      if (!isRecord(entry)) continue;
      const body = typeof entry.body === "string" ? entry.body.trim() : "";
      if (!body) continue;
      const title = typeof entry.title === "string" ? entry.title.trim() : "";
      parts.push(title ? `**${title}**：${body}` : body);
    }
  }
  if (Array.isArray(value.sections)) {
    for (const entry of value.sections) {
      if (!isRecord(entry)) continue;
      const sectionParts: string[] = [];
      if (typeof entry.title === "string" && entry.title.trim().length > 0) {
        sectionParts.push(`**${entry.title.trim()}**`);
      }
      if (typeof entry.body === "string" && entry.body.trim().length > 0) {
        sectionParts.push(entry.body.trim());
      }
      if (Array.isArray(entry.items)) {
        const bullets = entry.items
          .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          .map((item) => `- ${item.trim().replace(/\n/g, "\n  ")}`);
        if (bullets.length > 0) {
          sectionParts.push(bullets.join("\n"));
        }
      }
      if (sectionParts.length > 0) {
        parts.push(sectionParts.join("\n\n"));
      }
    }
  }
  if (typeof value.footer === "string" && value.footer.trim().length > 0) {
    parts.push(value.footer.trim());
  }

  if (parts.length > 0) {
    return parts.join("\n\n");
  }

  for (const [key, entry] of Object.entries(value)) {
    if (FALLBACK_METADATA_KEYS.has(key)) continue;
    const formatted = formatParsedJsonFallback(entry);
    if (formatted) {
      parts.push(formatted);
    }
  }
  return parts.join("\n\n");
}

function unescapeLooseJsonString(raw: string): string {
  return raw
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "")
    .replace(/\\t/g, "\t")
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'")
    .replace(/\\\\/g, "\\")
    .trim();
}

function extractLooseFieldStrings(trimmed: string): string {
  const parts: string[] = [];
  const fieldPattern =
    /(?:["']?(title|summary|body|footer|message|text|content)["']?)\s*:\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')/g;
  for (const match of trimmed.matchAll(fieldPattern)) {
    const key = match[1];
    const rawValue = match[2] ?? match[3] ?? "";
    const text = unescapeLooseJsonString(rawValue);
    if (!text) continue;
    parts.push(key === "title" ? `**${text}**` : text);
  }

  const itemsPattern = /["']?items["']?\s*:\s*\[([^\]]*)/g;
  for (const match of trimmed.matchAll(itemsPattern)) {
    const body = match[1] ?? "";
    const bullets: string[] = [];
    for (const itemMatch of body.matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/g)) {
      const text = unescapeLooseJsonString(itemMatch[1] ?? itemMatch[2] ?? "");
      if (text) {
        bullets.push(`- ${text.replace(/\n/g, "\n  ")}`);
      }
    }
    if (bullets.length > 0) {
      parts.push(bullets.join("\n"));
    }
  }

  return parts.join("\n\n");
}

export function extractReadableReplyFallback(code: string): string {
  if (typeof code !== "string") return "";
  const trimmed = code.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return "";

  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    return trimmed;
  }

  try {
    const parsed = parseJsonWithRepair(trimmed);
    const formatted = formatParsedJsonFallback(parsed);
    if (formatted) {
      return formatted;
    }
  } catch {
  }

  const extracted = extractLooseFieldStrings(trimmed);
  if (extracted) {
    return extracted;
  }

  return FALLBACK_UNAVAILABLE_TEXT;
}

export function segmentRichReplyMessage(text: string, phase: QuickChoicesPhase): RichReplySegment[] {
  if (phase === "complete") {
    const table = decisionTable(text);
    if (table) return table;
  }
  return segmentMarkdownFences(text, phase, (language) =>
    language === "reply" || language === "choices" ? language : null,
  );
}

export function splitRichReplyAndChoicesTimelineMessage(
  text: string,
  phase: QuickChoicesPhase,
  messageId?: string,
): PluginTimelineTransformResult | undefined {
  const segments = segmentRichReplyMessage(text, phase);
  if (!segments.some((segment) => segment.kind === "reply" || segment.kind === "choices")) {
    return undefined;
  }

  const items: PluginTimelineItem[] = segments.map((segment, index) => {
    if (segment.kind === "reply") {
      const data: RichReplyBlockData = {
        code: segment.code,
        complete: segment.complete,
        fenceIndex: segment.fenceIndex,
        ...(messageId !== undefined ? { messageId } : {}),
      };
      return {
        type: "plugin",
        id: messageId ? `${messageId}:reply:${segment.fenceIndex}` : `reply-block:${segment.fenceIndex}`,
        kind: RICH_REPLY_BLOCK_KIND,
        version: RICH_REPLY_TIMELINE_VERSION,
        data,
      };
    }

    if (segment.kind === "choices") {
      const data: QuickChoicesBlockData = {
        code: segment.code,
        complete: segment.complete,
        fenceIndex: segment.fenceIndex,
        ...(messageId !== undefined ? { messageId } : {}),
      };
      return {
        type: "plugin",
        id: messageId ? `${messageId}:choices:${segment.fenceIndex}` : `choices-block:${segment.fenceIndex}`,
        kind: QUICK_CHOICES_BLOCK_KIND,
        version: QUICK_CHOICES_TIMELINE_VERSION,
        data,
      };
    }

    const data: QuickChoicesTextData = {
      text: segment.text,
      phase: segment.phase,
    };
    return {
      type: "plugin",
      id: messageId ? `${messageId}:text:${index}` : `choices-text:${index}`,
      kind: QUICK_CHOICES_TEXT_KIND,
      version: QUICK_CHOICES_TIMELINE_VERSION,
      data,
    };
  });

  return { items };
}
