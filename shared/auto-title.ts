import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const AUTO_TITLE_SETTINGS_ID = "auto-title";
export const AUTO_TITLE_PENDING_KEY = "paseo-plus.auto-title.pending";
export const pendingTitleSchema = z.object({
  original: z.string().max(512).nullable(),
  generated: z.string().trim().min(1).max(100).regex(/^[^\r\n]+$/),
});

export function pendingBotTitle(title: string | null | undefined, metadata: Readonly<Record<string, unknown>> | null | undefined) {
  const pending = pendingTitleSchema.safeParse(metadata?.[AUTO_TITLE_PENDING_KEY]);
  if (!pending.success || pending.data.original !== (title ?? null) ||
      metadata?.[AUTO_TITLE_DONE_METADATA_KEY] || metadata?.[AUTO_TITLE_EXPLICIT_METADATA_KEY]) return;
  return pending.data.generated;
}

export const AUTO_TITLE_DONE_METADATA_KEY = "paseo-plus.auto-title.done";
export const AUTO_TITLE_EXPLICIT_METADATA_KEY = "paseo-plus.auto-title.explicit";

export const DEFAULT_AUTO_TITLE_CATEGORIES = "开发,修复,排查,调研,讨论,重构,运维,评审";
export const DEFAULT_AUTO_TITLE_TEMPLATE = "{type}｜{topic}";
export const DEFAULT_AUTO_TITLE_MAX_LENGTH = 24;

export const autoTitleNamingModeSchema = z.enum(["paseo", "template"]);
export type AutoTitleNamingMode = z.infer<typeof autoTitleNamingModeSchema>;
export const DEFAULT_AUTO_TITLE_NAMING_MODE: AutoTitleNamingMode = "paseo";

export const autoTitleSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  namingMode: autoTitleNamingModeSchema.default(DEFAULT_AUTO_TITLE_NAMING_MODE),
  categories: z.string().trim().max(120).default(DEFAULT_AUTO_TITLE_CATEGORIES),
  formatTemplate: z.string().trim().max(60).default(DEFAULT_AUTO_TITLE_TEMPLATE),
  maxLength: z.number().int().min(10).max(40).default(DEFAULT_AUTO_TITLE_MAX_LENGTH),
  customInstruction: z.string().trim().max(300).default(""),
});
export type AutoTitleSettingsValues = z.infer<typeof autoTitleSettingsSchema>;
export const DEFAULT_AUTO_TITLE_SETTINGS: AutoTitleSettingsValues = autoTitleSettingsSchema.parse({});

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasCustomTemplateConfig(values: Record<string, unknown>): boolean {
  const formatTemplate = typeof values.formatTemplate === "string" ? values.formatTemplate.trim() : "";
  const categories = typeof values.categories === "string" ? values.categories.trim() : "";
  const customInstruction = typeof values.customInstruction === "string" ? values.customInstruction.trim() : "";
  return (
    (formatTemplate.length > 0 && formatTemplate !== DEFAULT_AUTO_TITLE_TEMPLATE) ||
    (categories.length > 0 && categories !== DEFAULT_AUTO_TITLE_CATEGORIES) ||
    customInstruction.length > 0
  );
}

export const autoTitleSettings = defineSettings({
  id: AUTO_TITLE_SETTINGS_ID,
  scope: "host",
  version: 2,
  schema: autoTitleSettingsSchema,
  migrate(values, fromVersion) {
    if (fromVersion < 2 && isPlainRecord(values)) {
      return {
        ...values,
        namingMode: hasCustomTemplateConfig(values) ? "template" : DEFAULT_AUTO_TITLE_NAMING_MODE,
      };
    }
    return values;
  },
});

export const readPaseoTitlePromptRpc = defineRpc({
  name: "autotitle.paseo-prompt",
  input: z.object({}),
  output: z.object({
    available: z.boolean(),
    instructions: z.string().nullable().default(null),
  }),
});

export const renameAgentTitleRpc = defineRpc({
  name: "autotitle.rename",
  input: z.object({
    agentId: z.string().min(1),
    title: z.string().max(80).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    title: z.string().nullable().default(null),
    error: z.string().nullable().default(null),
  }),
});

export function parseAutoTitleCategories(raw: string): string[] {
  const seen = new Set<string>();
  const categories: string[] = [];
  for (const part of raw.split(/[,，、;；/|｜\n]+/u)) {
    const cleaned = part.replace(/\s+/gu, " ").trim().slice(0, 12);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    categories.push(cleaned);
  }
  return categories.length > 0 ? categories : ["开发", "修复", "排查", "调研", "讨论", "重构", "运维", "评审"];
}

export function sanitizeAutoTitleText(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function stripWrappingPunctuation(value: string): string {
  return value
    .replace(/^["'“”‘’「」『』【】《》\[\]()（）｜|:：\-\s]+/gu, "")
    .replace(/["'“”‘’「」『』【】《》\[\]()（）｜|:：。！？!?.，,；;\-\s]+$/gu, "")
    .trim();
}

function clipText(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  return value.slice(0, maxLength).replace(/[\uD800-\uDBFF]$/u, "").trim();
}

function formatMonthDay(now: Date): string {
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${month}-${day}`;
}

function normalizeTitleMaxLength(maxLength: number): number {
  return Math.max(10, Math.min(40, Math.floor(maxLength || DEFAULT_AUTO_TITLE_MAX_LENGTH)));
}

const WRAPPING_QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ["“", "”"],
  ["‘", "’"],
  ["「", "」"],
  ["『", "』"],
  ["《", "》"],
];

function stripOuterQuotesAndTrailingPunctuation(value: string): string {
  let current = value.trim();
  let stripped = true;
  while (stripped && current.length >= 2) {
    stripped = false;
    for (const [open, close] of WRAPPING_QUOTE_PAIRS) {
      if (current.startsWith(open) && current.endsWith(close)) {
        current = current.slice(open.length, current.length - close.length).trim();
        stripped = true;
        break;
      }
    }
  }
  return current.replace(/[。！？!?.，,；;：:\s]+$/gu, "").trim();
}

export function formatFreeAutoAgentTitle(rawTitle: string, maxLength: number): string | null {
  const normalized = stripOuterQuotesAndTrailingPunctuation(sanitizeAutoTitleText(rawTitle));
  if (!normalized) return null;
  return clipText(normalized, normalizeTitleMaxLength(maxLength));
}

export function formatAutoAgentTitle(
  parts: { type: string; topic: string },
  settings: Pick<AutoTitleSettingsValues, "categories" | "formatTemplate" | "maxLength">,
  now: Date = new Date(),
): string | null {
  const categories = parseAutoTitleCategories(settings.categories);
  const cleanedTopic = stripWrappingPunctuation(sanitizeAutoTitleText(parts.topic));
  if (!cleanedTopic) return null;

  const rawType = stripWrappingPunctuation(sanitizeAutoTitleText(parts.type));
  const matchedCategory =
    categories.find((item) => item.toLowerCase() === rawType.toLowerCase()) ??
    categories.find((item) => rawType.length > 0 && (item.includes(rawType) || rawType.includes(item))) ??
    (rawType.length > 0 && rawType.length <= 6 ? rawType : categories[0]);

  const template = sanitizeAutoTitleText(settings.formatTemplate) || DEFAULT_AUTO_TITLE_TEMPLATE;
  const dateToken = formatMonthDay(now);
  const rendered = template
    .replaceAll("{type}", matchedCategory)
    .replaceAll("{topic}", cleanedTopic)
    .replaceAll("{date}", dateToken);

  const normalized = sanitizeAutoTitleText(rendered);
  if (!normalized) return null;
  return clipText(normalized, normalizeTitleMaxLength(settings.maxLength));
}

const ALREADY_FORMATTED_TITLE_PATTERN = /^(?:[\u4e00-\u9fffA-Za-z0-9_-]{1,8}[｜|]\S|\[[^\]]{1,12}\]\s*\S|(?:\d{4}-)?\d{2}-\d{2}[｜|\s]\S)/u;

export function isAlreadyFormattedAgentTitle(title: string | null | undefined): boolean {
  const cleaned = sanitizeAutoTitleText(title ?? "");
  if (!cleaned) return false;
  return ALREADY_FORMATTED_TITLE_PATTERN.test(cleaned);
}

export function isDefaultDerivedAgentTitle(
  currentTitle: string | null | undefined,
  firstUserMessage: string | null | undefined,
): boolean {
  const title = sanitizeAutoTitleText(currentTitle ?? "");
  if (!title) return true;
  if (isAlreadyFormattedAgentTitle(title)) return false;

  const userText = sanitizeAutoTitleText(firstUserMessage ?? "");
  if (!userText) return false;

  const titleCore = title.replace(/(?:\.{2,}|…+)$/u, "").trim();
  if (titleCore.length < 2) return false;

  return userText.startsWith(titleCore);
}
