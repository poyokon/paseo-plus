import { useAgent } from "@getpaseo/plugin/client";
import type { PluginTimelineItem, PluginTimelineTransformResult } from "@getpaseo/plugin";
import type {
  PluginClientContext,
  PluginHostProps,
  PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { Markdown } from "@getpaseo/plugin/client/ui";
import type { ComponentType } from "react";
import { View } from "react-native";
import { z } from "zod";
import {
  FactoryPanelSpecSchema,
  type FactoryPanelMatch,
  type FactoryPanelSpec,
} from "../../shared/factory-panel";
import {
  QUICK_CHOICES_BLOCK_KIND,
  QUICK_CHOICES_TIMELINE_VERSION,
  type QuickChoicesBlockData,
} from "../../shared/quick-choices";
import {
  RICH_REPLY_BLOCK_KIND,
  RICH_REPLY_TIMELINE_VERSION,
  segmentRichReplyMessage,
  type RichReplyBlockData,
} from "../../shared/rich-reply";
import { withFactoryStore } from "./store";

export const FACTORY_CONVERSATION_TRANSFORMER_ID = "paseo-plus-factory-conversation";
export const FACTORY_CONVERSATION_CARD_KIND = "paseo-plus-factory-card";
export const FACTORY_CONVERSATION_PANEL_KIND = "paseo-plus-factory-panel";
export const FACTORY_CONVERSATION_TEXT_KIND = "paseo-plus-factory-text";
export const FACTORY_CONVERSATION_TIMELINE_VERSION = 1;

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export const factoryConversationCardDataSchema = z.object({
  runId: z
    .string()
    .trim()
    .min(1)
    .refine((value) => !CONTROL_CHAR_RE.test(value), "runId must not contain control characters"),
});
export type FactoryConversationCardData = z.infer<typeof factoryConversationCardDataSchema>;

export const factoryConversationPanelDataSchema = FactoryPanelSpecSchema;
export type FactoryConversationPanelData = FactoryPanelSpec;

export const factoryConversationTextDataSchema = z.object({
  text: z.string(),
});
export type FactoryConversationTextData = z.infer<typeof factoryConversationTextDataSchema>;

export type FactoryCardParseResult = {
  runId: string;
  before: string;
  after: string;
};

export type ParseFactoryCard = (text: string) => FactoryCardParseResult | null;
export type ParseFactoryPanel = (text: string) => FactoryPanelMatch | null;

export type ConversationFactoryCardProps = {
  agentId: string;
  workspaceId: string;
  runId: string;
  theme: PluginHostProps["theme"];
};

export type ConversationFactoryPanelProps = {
  agentId: string;
  workspaceId: string;
  spec: FactoryPanelSpec;
  theme: PluginHostProps["theme"];
};

function normalizeRunId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || CONTROL_CHAR_RE.test(trimmed)) return null;
  return trimmed;
}

function trimBlankEdgeLines(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim().length === 0) {
    start += 1;
  }
  while (end > start && lines[end - 1].trim().length === 0) {
    end -= 1;
  }
  return lines.slice(start, end).join("\n");
}

function parseValidatedFactoryCard(
  text: string,
  parseFactoryCard: ParseFactoryCard,
): FactoryCardParseResult | null {
  if (typeof parseFactoryCard !== "function") return null;
  let parsed: unknown;
  try {
    parsed = parseFactoryCard(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const candidate = parsed as Record<string, unknown>;
  const runId = normalizeRunId(candidate.runId);
  if (!runId) return null;
  if (typeof candidate.before !== "string" || typeof candidate.after !== "string") {
    return null;
  }
  return {
    runId,
    before: candidate.before,
    after: candidate.after,
  };
}

function appendTextOrQuickChoicesItems(
  items: PluginTimelineItem[],
  rawText: string,
  messageId: string | undefined,
  counters: { textIndex: number; choiceFenceIndex: number; replyFenceIndex: number },
): void {
  if (rawText.trim().length === 0) return;

  const segments = segmentRichReplyMessage(rawText, "complete");
  const hasBlocks = segments.some((segment) => segment.kind === "choices" || segment.kind === "reply");

  if (!hasBlocks) {
    const text = trimBlankEdgeLines(rawText);
    if (text.length === 0) return;
    const textIndex = counters.textIndex;
    counters.textIndex += 1;
    const data: FactoryConversationTextData = { text };
    items.push({
      type: "plugin",
      id: messageId ? `${messageId}:factory-text:${textIndex}` : `factory-text:${textIndex}`,
      kind: FACTORY_CONVERSATION_TEXT_KIND,
      version: FACTORY_CONVERSATION_TIMELINE_VERSION,
      data,
    });
    return;
  }

  for (const segment of segments) {
    if (segment.kind === "reply") {
      const fenceIndex = counters.replyFenceIndex;
      counters.replyFenceIndex += 1;
      const data: RichReplyBlockData = {
        code: segment.code,
        complete: segment.complete,
        fenceIndex,
        ...(messageId !== undefined ? { messageId } : {}),
      };
      items.push({
        type: "plugin",
        id: messageId ? `${messageId}:reply:${fenceIndex}` : `reply-block:${fenceIndex}`,
        kind: RICH_REPLY_BLOCK_KIND,
        version: RICH_REPLY_TIMELINE_VERSION,
        data,
      });
      continue;
    }

    if (segment.kind === "choices") {
      const fenceIndex = counters.choiceFenceIndex;
      counters.choiceFenceIndex += 1;
      const data: QuickChoicesBlockData = {
        code: segment.code,
        complete: segment.complete,
        fenceIndex,
        ...(messageId !== undefined ? { messageId } : {}),
      };
      items.push({
        type: "plugin",
        id: messageId ? `${messageId}:choices:${fenceIndex}` : `choices-block:${fenceIndex}`,
        kind: QUICK_CHOICES_BLOCK_KIND,
        version: QUICK_CHOICES_TIMELINE_VERSION,
        data,
      });
      continue;
    }

    const text = trimBlankEdgeLines(segment.text);
    if (text.length === 0) continue;
    const textIndex = counters.textIndex;
    counters.textIndex += 1;
    const data: FactoryConversationTextData = { text };
    items.push({
      type: "plugin",
      id: messageId ? `${messageId}:factory-text:${textIndex}` : `factory-text:${textIndex}`,
      kind: FACTORY_CONVERSATION_TEXT_KIND,
      version: FACTORY_CONVERSATION_TIMELINE_VERSION,
      data,
    });
  }
}

function parseValidatedFactoryPanel(
  text: string,
  parseFactoryPanel: ParseFactoryPanel | undefined,
): FactoryPanelMatch | null {
  if (typeof parseFactoryPanel !== "function") return null;
  let parsed: unknown;
  try {
    parsed = parseFactoryPanel(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const candidate = parsed as Record<string, unknown>;
  const validated = factoryConversationPanelDataSchema.safeParse(candidate.spec);
  if (!validated.success) return null;
  if (typeof candidate.before !== "string" || typeof candidate.after !== "string") {
    return null;
  }
  return {
    spec: validated.data,
    before: candidate.before,
    after: candidate.after,
  };
}

export function transformConversationTimelineMessage(
  text: string,
  phase: "streaming" | "complete",
  parseFactoryCard: ParseFactoryCard,
  messageId?: string,
  parseFactoryPanel?: ParseFactoryPanel,
): PluginTimelineTransformResult | undefined {
  if (phase !== "complete" || typeof text !== "string" || text.length === 0) {
    return undefined;
  }

  const parsed = parseValidatedFactoryCard(text, parseFactoryCard);
  if (parsed) {
    const items: PluginTimelineItem[] = [];
    const counters = { textIndex: 0, choiceFenceIndex: 0, replyFenceIndex: 0 };

    appendTextOrQuickChoicesItems(items, parsed.before, messageId, counters);

    const cardData: FactoryConversationCardData = { runId: parsed.runId };
    items.push({
      type: "plugin",
      id: messageId ? `${messageId}:factory-card` : `factory-card:${parsed.runId}`,
      kind: FACTORY_CONVERSATION_CARD_KIND,
      version: FACTORY_CONVERSATION_TIMELINE_VERSION,
      data: cardData,
    });

    appendTextOrQuickChoicesItems(items, parsed.after, messageId, counters);

    return { items };
  }

  const parsedPanel = parseValidatedFactoryPanel(text, parseFactoryPanel);
  if (!parsedPanel) {
    return undefined;
  }

  const items: PluginTimelineItem[] = [];
  const counters = { textIndex: 0, choiceFenceIndex: 0, replyFenceIndex: 0 };

  appendTextOrQuickChoicesItems(items, parsedPanel.before, messageId, counters);

  items.push({
    type: "plugin",
    id: messageId ? `${messageId}:factory-panel` : "factory-panel",
    kind: FACTORY_CONVERSATION_PANEL_KIND,
    version: FACTORY_CONVERSATION_TIMELINE_VERSION,
    data: parsedPanel.spec,
  });

  appendTextOrQuickChoicesItems(items, parsedPanel.after, messageId, counters);

  return { items };
}

function FactoryConversationTextItem({
  item,
}: PluginTimelineItemProps<FactoryConversationTextData>) {
  if (item.data.text.trim().length === 0) return null;
  return (
    <View testID="assistant-message">
      <Markdown>{item.data.text}</Markdown>
    </View>
  );
}

export function registerConversationTimeline(
  client: PluginClientContext,
  Card: ComponentType<ConversationFactoryCardProps>,
  parseFactoryCard: ParseFactoryCard,
  Panel?: ComponentType<ConversationFactoryPanelProps>,
  parseFactoryPanel?: ParseFactoryPanel,
): () => void {
  function ConversationFactoryCardItem({
    agentId,
    item,
    theme,
  }: PluginTimelineItemProps<FactoryConversationCardData>) {
    const agent = useAgent(agentId);
    if (agent?.id !== agentId || !agent.workspaceId?.trim()) return null;
    return <Card agentId={agentId} workspaceId={agent.workspaceId} runId={item.data.runId} theme={theme} />;
  }

  const WrappedCardItem = withFactoryStore(client, ConversationFactoryCardItem);
  const WrappedPanelItem = Panel
    ? withFactoryStore(
        client,
        function ConversationFactoryPanelItem({
          agentId,
          item,
          theme,
        }: PluginTimelineItemProps<FactoryConversationPanelData>) {
          const agent = useAgent(agentId);
          if (agent?.id !== agentId || !agent.workspaceId?.trim()) return null;
          return <Panel agentId={agentId} workspaceId={agent.workspaceId} spec={item.data} theme={theme} />;
        },
      )
    : null;
  const cleanups: Array<() => void | Promise<void>> = [];

  try {
    cleanups.push(
      client.addTimelineRenderer({
        kind: FACTORY_CONVERSATION_CARD_KIND,
        version: FACTORY_CONVERSATION_TIMELINE_VERSION,
        schema: factoryConversationCardDataSchema,
        Component: WrappedCardItem,
      }),
    );
    if (WrappedPanelItem) {
      cleanups.push(
        client.addTimelineRenderer({
          kind: FACTORY_CONVERSATION_PANEL_KIND,
          version: FACTORY_CONVERSATION_TIMELINE_VERSION,
          schema: factoryConversationPanelDataSchema,
          Component: WrappedPanelItem,
        }),
      );
    }
    cleanups.push(
      client.addTimelineRenderer({
        kind: FACTORY_CONVERSATION_TEXT_KIND,
        version: FACTORY_CONVERSATION_TIMELINE_VERSION,
        schema: factoryConversationTextDataSchema,
        Component: FactoryConversationTextItem,
      }),
    );
    cleanups.push(
      client.addTimelineTransformer({
        id: FACTORY_CONVERSATION_TRANSFORMER_ID,
        query: { itemType: "assistant_message" },
        transform({ item, phase }) {
          return transformConversationTimelineMessage(
            item.text,
            phase,
            parseFactoryCard,
            item.messageId,
            WrappedPanelItem ? parseFactoryPanel : undefined,
          );
        },
      }),
    );
  } catch (error) {
    while (cleanups.length > 0) {
      void cleanups.pop()?.();
    }
    throw error;
  }

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    while (cleanups.length > 0) {
      void cleanups.pop()?.();
    }
  };
}
