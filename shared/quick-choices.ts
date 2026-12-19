import { defineSettings, type PluginTimelineItem, type PluginTimelineTransformResult } from "@getpaseo/plugin";
import { z } from "zod";
import { closesFence, fenceContent, openingFence, type MarkdownFence } from "./markdown-fence";

export const QUICK_CHOICES_SETTINGS_ID = "quick-choices";

export const quickChoicesSettingsSchema = z.object({
  autoInstructions: z.boolean().default(true),
});

export type QuickChoicesSettingsValues = z.infer<typeof quickChoicesSettingsSchema>;

export const DEFAULT_QUICK_CHOICES_SETTINGS: QuickChoicesSettingsValues = {
  autoInstructions: true,
};

export const quickChoicesSettings = defineSettings({
  id: QUICK_CHOICES_SETTINGS_ID,
  scope: "host",
  version: 1,
  schema: quickChoicesSettingsSchema,
});

export const QUICK_CHOICES_BLOCK_KIND = "paseo-plus-choices-block";
export const QUICK_CHOICES_TEXT_KIND = "paseo-plus-choices-text";
export const QUICK_CHOICES_TIMELINE_VERSION = 1;

export const quickChoicesPhaseSchema = z.enum(["streaming", "complete"]);
export type QuickChoicesPhase = z.infer<typeof quickChoicesPhaseSchema>;

export const quickChoicesBlockDataSchema = z.object({
  code: z.string(),
  complete: z.boolean(),
  fenceIndex: z.number().int().min(0),
  messageId: z.string().optional(),
});
export type QuickChoicesBlockData = z.infer<typeof quickChoicesBlockDataSchema>;

export const quickChoicesTextDataSchema = z.object({
  text: z.string(),
  phase: quickChoicesPhaseSchema,
});
export type QuickChoicesTextData = z.infer<typeof quickChoicesTextDataSchema>;

export const QUICK_CHOICES_PROMPT_MARKER = "[paseo-plus:quick-choices]";

export const QUICK_CHOICES_SYSTEM_PROMPT = [
  QUICK_CHOICES_PROMPT_MARKER,
  "When asking the user to pick from 2 or more concrete options (e.g. plans A/B/C, next steps) or answer structured decision questions, append ONE ```choices fenced JSON block at the very end of your reply.",
  "Do NOT use ```choices when no decision or selection is requested.",
  "For a brief decision, use ordinary prose plus ```choices without a ```reply card. When both blocks are useful, keep background, trade-offs, and detailed analysis in ```reply. Keep options concise and unique in ```choices without restating the analysis. Omit duplicate option lists in prose or ```reply and omit any footer that prompts the user to choose.",
  "Single-question JSON: {\"title\"?: string, \"mode\"?: \"single\"|\"multi\", \"allowOther\"?: boolean, \"submitLabel\"?: string, \"options\": [{\"key\"?: \"A\", \"label\": string, \"description\"?: string, \"recommended\"?: boolean, \"value\"?: string}]}",
  "Multi-question JSON: {\"title\"?: string, \"submitLabel\"?: string, \"questions\": [{\"id\"?: string, \"title\": string, \"mode\"?: \"single\"|\"multi\", \"allowOther\"?: boolean, \"options\": [...]}]}",
  "Emit strict JSON (double quotes, no comments/trailing commas). Every option must have a non-empty \"label\".",
].join("\n");

export type ChoiceMode = "single" | "multi";

export type NormalizedChoiceOption = {
  key: string;
  label: string;
  description?: string;
  recommended: boolean;
  value?: string;
};

export type NormalizedChoiceQuestion = {
  id: string;
  title?: string;
  mode: ChoiceMode;
  allowOther: boolean;
  options: NormalizedChoiceOption[];
};

export type NormalizedChoicesSpec = {
  title?: string;
  submitLabel: string;
  questions: NormalizedChoiceQuestion[];
};

export type ChoicesAnswer = {
  selectedKeys: string[];
  otherText?: string;
};

export type ChoicesAnswersMap = Record<string, ChoicesAnswer>;

export type ParseChoicesResult =
  | { ok: true; spec: NormalizedChoicesSpec }
  | { ok: false; reason: string };

export type QuickChoicesSegment =
  | { kind: "text"; text: string; phase: QuickChoicesPhase }
  | { kind: "choices"; code: string; complete: boolean; fenceIndex: number };

const DEFAULT_SUBMIT_LABEL = "提交选择";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseOptionalText(value: unknown, field: string): { ok: true; value?: string } | { ok: false; reason: string } {
  if (value === undefined || value === null) return { ok: true };
  if (typeof value !== "string") return { ok: false, reason: `${field} must be a string` };
  const trimmed = value.trim();
  return trimmed.length > 0 ? { ok: true, value: trimmed } : { ok: true };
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

function parseOptionalMode(value: unknown): { ok: true; value: ChoiceMode } | { ok: false; reason: string } {
  if (value === undefined || value === null) return { ok: true, value: "single" };
  if (value === "single" || value === "multi") return { ok: true, value };
  return { ok: false, reason: "mode must be \"single\" or \"multi\"" };
}

export function autoChoiceKey(index: number): string {
  if (!Number.isInteger(index) || index < 0) return "A";
  let n = index;
  let result = "";
  while (n >= 0) {
    result = String.fromCharCode(65 + (n % 26)) + result;
    n = Math.floor(n / 26) - 1;
  }
  return result;
}

function normalizeOptions(
  rawOptions: unknown,
): { ok: true; options: NormalizedChoiceOption[] } | { ok: false; reason: string } {
  if (!Array.isArray(rawOptions) || rawOptions.length === 0) {
    return { ok: false, reason: "options must be a non-empty array" };
  }

  const options: NormalizedChoiceOption[] = [];
  const usedKeys = new Set<string>();
  let nextAutoIndex = 0;

  const allocateKey = (preferredIndex: number, rawKey?: string): string => {
    if (rawKey && !usedKeys.has(rawKey)) {
      usedKeys.add(rawKey);
      return rawKey;
    }
    const preferred = autoChoiceKey(preferredIndex);
    if (!usedKeys.has(preferred)) {
      usedKeys.add(preferred);
      return preferred;
    }
    while (usedKeys.has(autoChoiceKey(nextAutoIndex))) {
      nextAutoIndex += 1;
    }
    const fallback = autoChoiceKey(nextAutoIndex);
    nextAutoIndex += 1;
    usedKeys.add(fallback);
    return fallback;
  };

  for (let i = 0; i < rawOptions.length; i += 1) {
    const entry = rawOptions[i];
    if (!isRecord(entry)) {
      return { ok: false, reason: `option ${i + 1} must be an object` };
    }
    if (typeof entry.label !== "string" || entry.label.trim().length === 0) {
      return { ok: false, reason: `option ${i + 1} must have a non-empty label` };
    }
    const keyRes = parseOptionalText(entry.key, `option ${i + 1}.key`);
    if (!keyRes.ok) return keyRes;
    const descRes = parseOptionalText(entry.description, `option ${i + 1}.description`);
    if (!descRes.ok) return descRes;
    const valueRes = parseOptionalText(entry.value, `option ${i + 1}.value`);
    if (!valueRes.ok) return valueRes;
    const recRes = parseOptionalBoolean(entry.recommended, false, `option ${i + 1}.recommended`);
    if (!recRes.ok) return recRes;

    const option: NormalizedChoiceOption = {
      key: allocateKey(i, keyRes.value),
      label: entry.label.trim(),
      recommended: recRes.value,
      ...(descRes.value !== undefined ? { description: descRes.value } : {}),
      ...(valueRes.value !== undefined ? { value: valueRes.value } : {}),
    };
    options.push(option);
  }

  return { ok: true, options };
}

function normalizeQuestion(
  raw: Record<string, unknown>,
  index: number,
  usedIds: Set<string>,
  includeTitle: boolean,
): { ok: true; question: NormalizedChoiceQuestion } | { ok: false; reason: string } {
  const idRes = parseOptionalText(raw.id, `question ${index + 1}.id`);
  if (!idRes.ok) return idRes;
  const titleRes = includeTitle ? parseOptionalText(raw.title, `question ${index + 1}.title`) : { ok: true as const };
  if (!titleRes.ok) return titleRes;
  const modeRes = parseOptionalMode(raw.mode);
  if (!modeRes.ok) return modeRes;
  const allowOtherRes = parseOptionalBoolean(raw.allowOther, true, `question ${index + 1}.allowOther`);
  if (!allowOtherRes.ok) return allowOtherRes;
  const optionsRes = normalizeOptions(raw.options);
  if (!optionsRes.ok) return optionsRes;

  let id = idRes.value ?? `q${index + 1}`;
  if (usedIds.has(id)) {
    let suffix = index + 1;
    while (usedIds.has(`q${suffix}`)) {
      suffix += 1;
    }
    id = `q${suffix}`;
  }
  usedIds.add(id);

  return {
    ok: true,
    question: {
      id,
      ...(titleRes.value !== undefined ? { title: titleRes.value } : {}),
      mode: modeRes.value,
      allowOther: allowOtherRes.value,
      options: optionsRes.options,
    },
  };
}

export function parseChoicesBlock(code: string): ParseChoicesResult {
  if (typeof code !== "string") {
    return { ok: false, reason: "choices block must be a string" };
  }
  const trimmed = code.replace(/^\uFEFF/, "").trim();
  if (!trimmed) {
    return { ok: false, reason: "empty choices block" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, reason: "invalid JSON" };
  }

  if (!isRecord(parsed)) {
    return { ok: false, reason: "choices payload must be a JSON object" };
  }

  const titleRes = parseOptionalText(parsed.title, "title");
  if (!titleRes.ok) return titleRes;
  const submitLabelRes = parseOptionalText(parsed.submitLabel, "submitLabel");
  if (!submitLabelRes.ok) return submitLabelRes;
  const submitLabel = submitLabelRes.value ?? DEFAULT_SUBMIT_LABEL;

  const usedIds = new Set<string>();

  if (parsed.questions !== undefined) {
    if (!Array.isArray(parsed.questions) || parsed.questions.length === 0) {
      return { ok: false, reason: "questions must be a non-empty array" };
    }
    const questions: NormalizedChoiceQuestion[] = [];
    for (let i = 0; i < parsed.questions.length; i += 1) {
      const entry = parsed.questions[i];
      if (!isRecord(entry)) {
        return { ok: false, reason: `question ${i + 1} must be an object` };
      }
      const qRes = normalizeQuestion(entry, i, usedIds, true);
      if (!qRes.ok) return qRes;
      questions.push(qRes.question);
    }
    return {
      ok: true,
      spec: {
        ...(titleRes.value !== undefined ? { title: titleRes.value } : {}),
        submitLabel,
        questions,
      },
    };
  }

  if (parsed.options !== undefined) {
    const qRes = normalizeQuestion(parsed, 0, usedIds, false);
    if (!qRes.ok) return qRes;
    return {
      ok: true,
      spec: {
        ...(titleRes.value !== undefined ? { title: titleRes.value } : {}),
        submitLabel,
        questions: [qRes.question],
      },
    };
  }

  return { ok: false, reason: "choices payload must include options or questions" };
}

function isChoicesFenceInfo(line: string, fence: MarkdownFence): boolean {
  const info = line.slice(fence.indent + fence.marker.length).trim();
  if (!info) return false;
  const language = info.split(/\s+/)[0]?.toLowerCase();
  return language === "choices";
}

type RawSegment =
  | { kind: "text"; text: string }
  | { kind: "choices"; code: string; complete: boolean; fenceIndex: number };

export function segmentQuickChoicesMessage(text: string, phase: QuickChoicesPhase): QuickChoicesSegment[] {
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const rawSegments: RawSegment[] = [];
  let textLines: string[] = [];
  let fenceCount = 0;
  let activeFence:
    | { kind: "choices"; fence: MarkdownFence; lines: string[]; fenceIndex: number }
    | { kind: "other"; fence: MarkdownFence }
    | null = null;

  const flushText = () => {
    if (textLines.length === 0) return;
    const joined = textLines.join("\n");
    textLines = [];
    if (joined.trim().length > 0) {
      rawSegments.push({ kind: "text", text: joined.replace(/^\n+|\n+$/g, "") });
    }
  };

  for (const line of lines) {
    if (activeFence) {
      if (activeFence.kind === "choices") {
        if (closesFence(line, activeFence.fence)) {
          rawSegments.push({
            kind: "choices",
            code: activeFence.lines.join("\n"),
            complete: true,
            fenceIndex: activeFence.fenceIndex,
          });
          activeFence = null;
        } else {
          activeFence.lines.push(fenceContent(line, activeFence.fence) ?? line);
        }
        continue;
      }

      if (closesFence(line, activeFence.fence)) {
        textLines.push(line);
        activeFence = null;
        continue;
      }

      if (activeFence.fence.containers.length > 0 && fenceContent(line, activeFence.fence) === undefined) {
        activeFence = null;
      } else {
        textLines.push(line);
        continue;
      }
    }

    const fence = openingFence(line);
    if (fence) {
      if (fence.containers.length === 0 && isChoicesFenceInfo(line, fence)) {
        flushText();
        activeFence = { kind: "choices", fence, lines: [], fenceIndex: fenceCount };
        fenceCount += 1;
        continue;
      }
      activeFence = { kind: "other", fence };
    }

    textLines.push(line);
  }

  if (activeFence?.kind === "choices") {
    rawSegments.push({
      kind: "choices",
      code: activeFence.lines.join("\n"),
      complete: phase === "complete",
      fenceIndex: activeFence.fenceIndex,
    });
  } else {
    flushText();
  }

  if (fenceCount === 0) {
    return text.length > 0 ? [{ kind: "text", text, phase }] : [];
  }

  return rawSegments.map((segment, index): QuickChoicesSegment => {
    if (segment.kind === "choices") {
      return segment;
    }
    return {
      kind: "text",
      text: segment.text,
      phase: index < rawSegments.length - 1 ? "complete" : phase,
    };
  });
}

export function splitQuickChoicesTimelineMessage(
  text: string,
  phase: QuickChoicesPhase,
  messageId?: string,
): PluginTimelineTransformResult | undefined {
  const segments = segmentQuickChoicesMessage(text, phase);
  if (!segments.some((segment) => segment.kind === "choices")) {
    return undefined;
  }

  const items: PluginTimelineItem[] = segments.map((segment, index) => {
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

export function formatSingleChoiceReply(option: NormalizedChoiceOption): string {
  const value = option.value?.trim();
  if (value) return value;
  return `选择 ${option.key}：${option.label}`;
}

function formatOptionToken(option: NormalizedChoiceOption): string {
  const value = option.value?.trim();
  if (value) return value;
  return `${option.key}：${option.label}`;
}

function resolveSelectedOptions(
  question: NormalizedChoiceQuestion,
  selectedKeys: readonly string[] | undefined,
): NormalizedChoiceOption[] {
  if (!selectedKeys || selectedKeys.length === 0) return [];
  const keySet = new Set(selectedKeys);
  const matched = question.options.filter((option) => keySet.has(option.key));
  return question.mode === "single" ? matched.slice(0, 1) : matched;
}

const LEADING_QUESTION_NUMBER = /^(?:\(\d+\)|（\d+）|\d+(?:[.．](?!\d)|[)）、]))\s*/;

export function formatMultiQuestionHeading(title: string | undefined, index: number): string {
  const cleaned = title?.trim().replace(LEADING_QUESTION_NUMBER, "").trim();
  return cleaned && cleaned.length > 0 ? cleaned : `问题 ${index + 1}`;
}

export function formatChoicesSubmissionReply(
  spec: NormalizedChoicesSpec,
  answers: ChoicesAnswersMap,
): string {
  if (spec.questions.length === 0) return "";

  if (spec.questions.length === 1) {
    const question = spec.questions[0];
    const answer = answers[question.id];
    if (!answer) return "";
    const selected = resolveSelectedOptions(question, answer.selectedKeys);
    const otherText = question.allowOther ? (answer.otherText?.trim() ?? "") : "";

    if (selected.length === 0 && !otherText) return "";
    if (selected.length === 1 && !otherText) {
      return formatSingleChoiceReply(selected[0]);
    }
    if (selected.length === 0 && otherText) {
      return `其他：${otherText}`;
    }

    const lines = selected.map((option) => `- ${formatOptionToken(option)}`);
    if (otherText) {
      lines.push(`- 其他：${otherText}`);
    }
    return `已选择：\n${lines.join("\n")}`;
  }

  const lines: string[] = [];
  for (let i = 0; i < spec.questions.length; i += 1) {
    const question = spec.questions[i];
    const answer = answers[question.id];
    if (!answer) continue;
    const selected = resolveSelectedOptions(question, answer.selectedKeys);
    const otherText = question.allowOther ? (answer.otherText?.trim() ?? "") : "";
    if (selected.length === 0 && !otherText) continue;

    const parts = selected.map((option) => formatOptionToken(option));
    if (otherText) {
      parts.push(`其他：${otherText}`);
    }
    const heading = formatMultiQuestionHeading(question.title, i);
    lines.push(`${i + 1}. ${heading}：${parts.join("；")}`);
  }

  return lines.join("\n");
}
