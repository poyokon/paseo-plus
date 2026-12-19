import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
import { test } from "node:test";
import { compileFunction } from "node:vm";
import type { PluginTimelineItem, PluginTimelineTransformResult } from "@getpaseo/plugin";
import type {
  PluginClientContext,
  PluginHostProps,
  PluginTimelineItemProps,
  PluginTimelineRendererContribution,
  PluginTimelineTransformerContribution,
} from "@getpaseo/plugin/client";
import type { ComponentType, ReactElement } from "react";
import ts from "typescript";
import { z, type ZodType } from "zod";
import type {
  ConversationFactoryCardProps,
  ConversationFactoryPanelProps,
  FactoryCardParseResult,
  FactoryConversationCardData,
  FactoryConversationPanelData,
  FactoryConversationTextData,
  ParseFactoryCard,
  ParseFactoryPanel,
} from "./conversation-timeline";

const loader = registerLocalTs();
const sharedFactoryCard = await import("../../shared/factory-card");
const sharedFactoryPanel = await import("../../shared/factory-panel");
const sharedQuickChoices = await import("../../shared/quick-choices");
const sharedRichReply = await import("../../shared/rich-reply");
loader.deregister();

const { parseFactoryCard } = sharedFactoryCard;
const { parseFactoryPanel } = sharedFactoryPanel;
const {
  QUICK_CHOICES_BLOCK_KIND,
  QUICK_CHOICES_TEXT_KIND,
  QUICK_CHOICES_TIMELINE_VERSION,
  parseChoicesBlock,
  quickChoicesBlockDataSchema,
  splitQuickChoicesTimelineMessage,
} = sharedQuickChoices;

type VNode = {
  type: unknown;
  props: Record<string, unknown>;
  key: string | null;
};

const FRAGMENT = Symbol("Fragment");
const SAMPLE_UUID = "f47ac10b-58cc-4372-a567-0e02b2c3d479";

const baseTheme: PluginHostProps["theme"] = {
  colors: {
    surface0: "#0D0E11",
    surface1: "#14161B",
    surface2: "#1C1F28",
    border: "#23262E",
    foreground: "#F3F4F6",
    foregroundMuted: "#9BA1AE",
    accent: "#5E6AD2",
    accentForeground: "#FFFFFF",
    statusWarning: "#F59E0B",
    statusSuccess: "#10B981",
    statusDanger: "#EF4444",
  },
};

function isVNode(value: unknown): value is VNode {
  return typeof value === "object" && value !== null && "type" in value && "props" in value;
}

function compileTsx(
  relativePath: string,
): (exports: Record<string, unknown>, require: (id: string) => unknown) => unknown {
  const source = readFileSync(new URL(relativePath, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName: relativePath,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  return compileFunction(outputText, ["exports", "require"]) as (
    exports: Record<string, unknown>,
    require: (id: string) => unknown,
  ) => unknown;
}

const loadConversationTimeline = compileTsx("./conversation-timeline.tsx");

type ConversationTimelineModule = {
  FACTORY_CONVERSATION_TRANSFORMER_ID: string;
  FACTORY_CONVERSATION_CARD_KIND: string;
  FACTORY_CONVERSATION_PANEL_KIND: string;
  FACTORY_CONVERSATION_TEXT_KIND: string;
  FACTORY_CONVERSATION_TIMELINE_VERSION: number;
  factoryConversationCardDataSchema: ZodType<FactoryConversationCardData>;
  factoryConversationPanelDataSchema: ZodType<FactoryConversationPanelData>;
  factoryConversationTextDataSchema: ZodType<FactoryConversationTextData>;
  transformConversationTimelineMessage: (
    text: string,
    phase: "streaming" | "complete",
    parseCard: ParseFactoryCard,
    messageId?: string,
    parsePanel?: ParseFactoryPanel,
  ) => PluginTimelineTransformResult | undefined;
  registerConversationTimeline: (
    client: PluginClientContext,
    Card: ComponentType<ConversationFactoryCardProps>,
    parseCard: ParseFactoryCard,
    Panel?: ComponentType<ConversationFactoryPanelProps>,
    parsePanel?: ParseFactoryPanel,
  ) => () => void;
};

function expandVNode(node: unknown): unknown {
  if (node == null || typeof node === "boolean" || typeof node === "string" || typeof node === "number") {
    return node;
  }
  if (Array.isArray(node)) {
    return node.map(expandVNode);
  }
  if (!isVNode(node)) {
    return node;
  }
  if (node.type === FRAGMENT) {
    return expandVNode(node.props.children);
  }
  if (typeof node.type === "function") {
    return expandVNode((node.type as (props: Record<string, unknown>) => unknown)(node.props));
  }
  const nextProps = { ...node.props };
  if ("children" in nextProps) {
    nextProps.children = expandVNode(nextProps.children);
  }
  return { type: node.type, props: nextProps, key: node.key };
}

function createTimelineHarness() {
  const reactRuntime = {
    Fragment: FRAGMENT,
    jsx(type: unknown, props: Record<string, unknown>, key?: string | number) {
      return { type, props: props ?? {}, key: key !== undefined ? String(key) : null };
    },
    jsxs(type: unknown, props: Record<string, unknown>, key?: string | number) {
      return { type, props: props ?? {}, key: key !== undefined ? String(key) : null };
    },
  };

  const reactNative = {
    View: (props: Record<string, unknown>) => ({ type: "View", props, key: null }),
  };

  const clientUi = {
    Markdown: (props: Record<string, unknown>) => ({ type: "Markdown", props, key: null }),
  };

  const storeWrapCalls: Array<{ client: PluginClientContext; Component: ComponentType<unknown> }> = [];

  const storeStub = {
    withFactoryStore<Props extends object>(
      client: PluginClientContext,
      Component: ComponentType<Props>,
    ) {
      storeWrapCalls.push({ client, Component: Component as ComponentType<unknown> });
      return function FactoryStoreBoundary(props: Props) {
        return {
          type: "FactoryStoreBoundary",
          props: {
            client,
            children: {
              type: Component,
              props: props as Record<string, unknown>,
              key: null,
            },
          },
          key: null,
        };
      };
    },
  };

  const modules: Record<string, unknown> = {
    "react/jsx-runtime": reactRuntime,
    "react-native": reactNative,
    "@getpaseo/plugin/client": { useAgent: (id: string) => ({ id, workspaceId: `ws-${id}` }) },
    "@getpaseo/plugin/client/ui": clientUi,
    "zod": { z },
    "../../shared/factory-panel": sharedFactoryPanel,
    "../../shared/quick-choices": sharedQuickChoices,
    "../../shared/rich-reply": sharedRichReply,
    "./store": storeStub,
  };

  const exportsObj: Record<string, unknown> = {};
  loadConversationTimeline(exportsObj, (id: string) => {
    if (id in modules) return modules[id];
    throw new Error(`Unexpected module require in conversation-timeline.test.ts: ${id}`);
  });

  return {
    mod: exportsObj as unknown as ConversationTimelineModule,
    storeWrapCalls,
  };
}

type MockTimelineClientOptions = {
  failAtRegistration?: number;
  asyncCleanup?: boolean;
};

type AssistantTransformer = PluginTimelineTransformerContribution<"assistant_message">;

function createMockTimelineClient(options: MockTimelineClientOptions = {}) {
  const events: string[] = [];
  const renderers: PluginTimelineRendererContribution[] = [];
  const transformers: AssistantTransformer[] = [];
  let registrationIndex = 0;

  const client = {
    addTimelineRenderer(contribution: PluginTimelineRendererContribution) {
      registrationIndex += 1;
      events.push(`register:renderer:${contribution.kind}`);
      if (options.failAtRegistration === registrationIndex) {
        throw new Error(`renderer registration failed at #${registrationIndex}`);
      }
      renderers.push(contribution);
      return () => {
        events.push(`cleanup:renderer:${contribution.kind}`);
        if (options.asyncCleanup) {
          return Promise.resolve();
        }
      };
    },
    addTimelineTransformer(contribution: AssistantTransformer) {
      registrationIndex += 1;
      events.push(`register:transformer:${contribution.id}`);
      if (options.failAtRegistration === registrationIndex) {
        throw new Error(`transformer registration failed at #${registrationIndex}`);
      }
      transformers.push(contribution);
      return () => {
        events.push(`cleanup:transformer:${contribution.id}`);
        if (options.asyncCleanup) {
          return Promise.resolve();
        }
      };
    },
  } as unknown as PluginClientContext;

  return { client, events, renderers, transformers };
}

function runPipeline(
  transformers: readonly AssistantTransformer[],
  text: string,
  phase: "streaming" | "complete",
  messageId?: string,
): { winnerId: string | null; result: PluginTimelineTransformResult | undefined } {
  for (const transformer of transformers) {
    assert.equal(transformer.query.itemType, "assistant_message");
    const result = transformer.transform({
      item: {
        type: "assistant_message",
        text,
        ...(messageId !== undefined ? { messageId } : {}),
      } as Parameters<AssistantTransformer["transform"]>[0]["item"],
      phase,
    });
    if (result !== undefined) {
      return { winnerId: transformer.id, result };
    }
  }
  return { winnerId: null, result: undefined };
}

test("schemas and constants enforce strict runId and text contracts", () => {
  const { mod } = createTimelineHarness();

  assert.equal(mod.FACTORY_CONVERSATION_TRANSFORMER_ID, "paseo-plus-factory-conversation");
  assert.equal(mod.FACTORY_CONVERSATION_CARD_KIND, "paseo-plus-factory-card");
  assert.equal(mod.FACTORY_CONVERSATION_TEXT_KIND, "paseo-plus-factory-text");
  assert.equal(mod.FACTORY_CONVERSATION_TIMELINE_VERSION, 1);

  assert.deepEqual(mod.factoryConversationCardDataSchema.parse({ runId: `  ${SAMPLE_UUID}  ` }), {
    runId: SAMPLE_UUID,
  });

  const invalidRunIds: unknown[] = [
    "",
    "   ",
    "run\n1",
    "run\r1",
    "run\t1",
    "run\u00001",
    "run\u001f1",
    "run\u007f1",
    123,
    null,
    undefined,
  ];
  for (const runId of invalidRunIds) {
    assert.equal(
      mod.factoryConversationCardDataSchema.safeParse({ runId }).success,
      false,
      `Expected card schema to reject runId=${JSON.stringify(runId)}`,
    );
  }
  assert.equal(mod.factoryConversationCardDataSchema.safeParse({}).success, false);

  assert.deepEqual(mod.factoryConversationTextDataSchema.parse({ text: "hello" }), { text: "hello" });
  assert.deepEqual(mod.factoryConversationTextDataSchema.parse({ text: "" }), { text: "" });
  assert.equal(mod.factoryConversationTextDataSchema.safeParse({ text: 42 }).success, false);
  assert.equal(mod.factoryConversationTextDataSchema.safeParse({}).success, false);
});

test("streaming phase always yields undefined without invoking parseFactoryCard", () => {
  const { mod } = createTimelineHarness();

  const completeMessage = [
    "已启动后台工厂流水线：",
    "",
    "```factory",
    `{"runId":"${SAMPLE_UUID}"}`,
    "```",
    "",
    "请等待阶段同步。",
  ].join("\n");

  const partialMessage = [
    "正在创建卡片：",
    "```factory",
    `{"runId":"${SAMPLE_UUID}"`,
  ].join("\n");

  assert.equal(
    mod.transformConversationTimelineMessage(completeMessage, "streaming", parseFactoryCard, "msg-stream-1"),
    undefined,
  );
  assert.equal(
    mod.transformConversationTimelineMessage(partialMessage, "streaming", parseFactoryCard, "msg-stream-2"),
    undefined,
  );

  let parseCalls = 0;
  const spyParser: ParseFactoryCard = (input) => {
    parseCalls += 1;
    return parseFactoryCard(input);
  };
  assert.equal(
    mod.transformConversationTimelineMessage(completeMessage, "streaming", spyParser, "msg-stream-3"),
    undefined,
  );
  assert.equal(parseCalls, 0);
});

test("invalid factory blocks and malformed parser outputs safely fall back to undefined", () => {
  const { mod } = createTimelineHarness();

  const invalidMessages = [
    "",
    "普通回复，没有工厂卡片。",
    "```factory\n{\"runId\":\"run-1\"}",
    "```factory\n{invalid json}\n```",
    `\`\`\`factory\n{"runId":"${SAMPLE_UUID}","extra":true}\n\`\`\``,
    "```factory\n{\"runId\":\"../escape\"}\n```",
    "```factory\n{\"runId\":\"run 1\"}\n```",
    "```factory\n{\"runId\":\"-leading-dash\"}\n```",
    `\`\`\`factory\n{"runId":"${"r".repeat(129)}"}\n\`\`\``,
    "~~~factory\n{\"runId\":\"run-1\"}\n~~~",
    "````factory\n{\"runId\":\"run-1\"}\n````",
    "```FACTORY\n{\"runId\":\"run-1\"}\n```",
    "```factory json\n{\"runId\":\"run-1\"}\n```",
    ["> ```factory", `> {"runId":"${SAMPLE_UUID}"}`, "> ```"].join("\n"),
    ["- 示例：", "  ```factory", `  {"runId":"${SAMPLE_UUID}"}`, "  ```"].join("\n"),
    ["````markdown", "```factory", `{"runId":"${SAMPLE_UUID}"}`, "```", "````"].join("\n"),
    [
      "```factory",
      `{"runId":"${SAMPLE_UUID}"}`,
      "```",
      "",
      "```factory",
      '{"runId":"run-2"}',
      "```",
    ].join("\n"),
  ];

  for (const text of invalidMessages) {
    assert.equal(
      mod.transformConversationTimelineMessage(text, "complete", parseFactoryCard, "msg-invalid"),
      undefined,
      `Expected undefined for invalid message:\n${text}`,
    );
  }

  assert.equal(
    mod.transformConversationTimelineMessage(null as unknown as string, "complete", parseFactoryCard, "msg-null"),
    undefined,
  );
  assert.equal(
    mod.transformConversationTimelineMessage(
      `\`\`\`factory\n{"runId":"${SAMPLE_UUID}"}\n\`\`\``,
      "complete",
      null as unknown as ParseFactoryCard,
      "msg-nonfn",
    ),
    undefined,
  );

  const throwingParser: ParseFactoryCard = () => {
    throw new Error("parser exploded");
  };
  assert.equal(
    mod.transformConversationTimelineMessage("any", "complete", throwingParser, "msg-throw"),
    undefined,
  );

  const badReturnValues: unknown[] = [
    null,
    undefined,
    "run-1",
    42,
    [],
    { runId: "", before: "", after: "" },
    { runId: "   ", before: "", after: "" },
    { runId: "run\n1", before: "", after: "" },
    { runId: "run\u00001", before: "", after: "" },
    { runId: "run\u007f1", before: "", after: "" },
    { runId: 123, before: "", after: "" },
    { runId: "run-1", before: 123, after: "" },
    { runId: "run-1", before: "", after: null },
  ];
  for (const badReturn of badReturnValues) {
    const faultyParser = (() => badReturn) as unknown as ParseFactoryCard;
    assert.equal(
      mod.transformConversationTimelineMessage("any", "complete", faultyParser, "msg-bad-ret"),
      undefined,
      `Expected undefined for faulty parser return ${JSON.stringify(badReturn)}`,
    );
  }

  const trimmedResult = mod.transformConversationTimelineMessage(
    "any",
    "complete",
    () => ({ runId: "  run-trim-1  ", before: "  \n\t\n ", after: "\r\n   " }),
    "msg-trim",
  );
  assert.deepEqual(trimmedResult, {
    items: [
      {
        type: "plugin",
        id: "msg-trim:factory-card",
        kind: mod.FACTORY_CONVERSATION_CARD_KIND,
        version: mod.FACTORY_CONVERSATION_TIMELINE_VERSION,
        data: { runId: "run-trim-1" },
      },
    ],
  });
});

test("valid factory blocks preserve before/after markdown and emit deterministic schema-valid items", () => {
  const { mod } = createTimelineHarness();

  const cardOnly = ["", "```factory", `{"runId":"${SAMPLE_UUID}"}`, "```", "   "].join("\n");
  assert.deepEqual(mod.transformConversationTimelineMessage(cardOnly, "complete", parseFactoryCard, "msg-only"), {
    items: [
      {
        type: "plugin",
        id: "msg-only:factory-card",
        kind: mod.FACTORY_CONVERSATION_CARD_KIND,
        version: 1,
        data: { runId: SAMPLE_UUID },
      },
    ],
  });

  const beforeOnly = ["已提交工厂任务：", "", "```factory", '{"runId":"run-before"}', "```"].join("\r\n");
  assert.deepEqual(mod.transformConversationTimelineMessage(beforeOnly, "complete", parseFactoryCard, "msg-before"), {
    items: [
      {
        type: "plugin",
        id: "msg-before:factory-text:0",
        kind: mod.FACTORY_CONVERSATION_TEXT_KIND,
        version: 1,
        data: { text: "已提交工厂任务：" },
      },
      {
        type: "plugin",
        id: "msg-before:factory-card",
        kind: mod.FACTORY_CONVERSATION_CARD_KIND,
        version: 1,
        data: { runId: "run-before" },
      },
    ],
  });

  const afterOnly = ["```factory", '{"runId":"run-after"}', "```", "", "  - 卡片将自动同步状态"].join("\n");
  assert.deepEqual(mod.transformConversationTimelineMessage(afterOnly, "complete", parseFactoryCard), {
    items: [
      {
        type: "plugin",
        id: "factory-card:run-after",
        kind: mod.FACTORY_CONVERSATION_CARD_KIND,
        version: 1,
        data: { runId: "run-after" },
      },
      {
        type: "plugin",
        id: "factory-text:0",
        kind: mod.FACTORY_CONVERSATION_TEXT_KIND,
        version: 1,
        data: { text: "  - 卡片将自动同步状态" },
      },
    ],
  });

  const richAround = [
    "执行前说明：",
    "",
    "````markdown",
    "```factory",
    '{"runId":"doc-example"}',
    "```",
    "````",
    "",
    "```factory",
    `{"runId":"${SAMPLE_UUID}"}`,
    "```",
    "",
    "  - 观察阶段变化",
    "  - 完成后点击验收",
  ].join("\n");

  const withId = mod.transformConversationTimelineMessage(richAround, "complete", parseFactoryCard, "msg-rich");
  assert.ok(withId);
  assert.equal(withId.items.length, 3);
  assert.deepEqual(withId.items, [
    {
      type: "plugin",
      id: "msg-rich:factory-text:0",
      kind: mod.FACTORY_CONVERSATION_TEXT_KIND,
      version: 1,
      data: {
        text: ["执行前说明：", "", "````markdown", "```factory", '{"runId":"doc-example"}', "```", "````"].join("\n"),
      },
    },
    {
      type: "plugin",
      id: "msg-rich:factory-card",
      kind: mod.FACTORY_CONVERSATION_CARD_KIND,
      version: 1,
      data: { runId: SAMPLE_UUID },
    },
    {
      type: "plugin",
      id: "msg-rich:factory-text:1",
      kind: mod.FACTORY_CONVERSATION_TEXT_KIND,
      version: 1,
      data: { text: ["  - 观察阶段变化", "  - 完成后点击验收"].join("\n") },
    },
  ]);

  for (const item of withId.items) {
    if (item.kind === mod.FACTORY_CONVERSATION_CARD_KIND) {
      mod.factoryConversationCardDataSchema.parse(item.data);
    } else {
      mod.factoryConversationTextDataSchema.parse(item.data);
    }
  }

  const withoutId = mod.transformConversationTimelineMessage(richAround, "complete", parseFactoryCard);
  assert.deepEqual(
    withoutId?.items.map((item) => item.id),
    ["factory-text:0", `factory-card:${SAMPLE_UUID}`, "factory-text:1"],
  );
});

test("coexistence with Quick Choices pipeline keeps pure choices, pure factory, mixed blocks, and quoted examples safe", () => {
  const { mod } = createTimelineHarness();
  const mock = createMockTimelineClient();
  const dispose = mod.registerConversationTimeline(mock.client, () => null, parseFactoryCard);

  const factoryTransformer = mock.transformers[0];
  assert.ok(factoryTransformer);

  const quickChoicesTransformer: AssistantTransformer = {
    id: "paseo-plus-quick-choices",
    query: { itemType: "assistant_message" },
    transform({ item, phase }) {
      return splitQuickChoicesTimelineMessage(item.text, phase, item.messageId);
    },
  };

  const orders: Array<{ name: string; list: AssistantTransformer[] }> = [
    { name: "factory-first", list: [factoryTransformer, quickChoicesTransformer] },
    { name: "quick-choices-first", list: [quickChoicesTransformer, factoryTransformer] },
  ];

  const pureChoicesMessage = [
    "请选择执行方案：",
    "",
    "```choices",
    '{"options":[{"label":"方案 A","recommended":true},{"label":"方案 B"}]}',
    "```",
  ].join("\n");

  const pureFactoryMessage = [
    "已进入软件工厂执行：",
    "",
    "```factory",
    `{"runId":"${SAMPLE_UUID}"}`,
    "```",
    "",
    "后续进度将同步在卡片中。",
  ].join("\n");

  const mixedChoicesAfterFactory = [
    "已启动任务：",
    "",
    "```factory",
    `{"runId":"${SAMPLE_UUID}"}`,
    "```",
    "",
    "```choices",
    '{"options":[{"label":"继续观察"},{"label":"查看详情"}]}',
    "```",
  ].join("\n");

  const mixedChoicesBeforeFactory = [
    "```choices",
    '{"options":[{"label":"确认方案"}]}',
    "```",
    "",
    "```factory",
    `{"runId":"${SAMPLE_UUID}"}`,
    "```",
  ].join("\n");

  const mixedTildeChoicesAfterFactory = [
    "```factory",
    `{"runId":"${SAMPLE_UUID}"}`,
    "```",
    "",
    "~~~CHOICES json",
    '{"options":[{"label":"继续"}]}',
    "~~~",
  ].join("\n");

  const factoryWithQuotedChoicesExample = [
    "说明：以下仅是引用示例，不会触发快捷选项：",
    "> ```choices",
    '> {"options":[{"label":"仅示例"}]}',
    "> ```",
    "",
    "```factory",
    `{"runId":"${SAMPLE_UUID}"}`,
    "```",
  ].join("\n");

  const factoryWithDocumentedChoicesExample = [
    "格式示例：",
    "````markdown",
    "```choices",
    '{"options":[{"label":"示例选项"}]}',
    "```",
    "````",
    "",
    "```factory",
    `{"runId":"${SAMPLE_UUID}"}`,
    "```",
  ].join("\n");

  const streamingUnclosedChoices = [
    "请选择：",
    "```choices",
    '{"options":[{"label":"进行中"',
  ].join("\n");

  for (const order of orders) {
    const pureChoicesComplete = runPipeline(order.list, pureChoicesMessage, "complete", "m-qc");
    assert.equal(pureChoicesComplete.winnerId, "paseo-plus-quick-choices", order.name);
    assert.deepEqual(
      pureChoicesComplete.result?.items.map((item) => item.kind),
      [QUICK_CHOICES_TEXT_KIND, QUICK_CHOICES_BLOCK_KIND],
      order.name,
    );

    const pureChoicesStreaming = runPipeline(order.list, pureChoicesMessage, "streaming", "m-qc-stream");
    assert.equal(pureChoicesStreaming.winnerId, "paseo-plus-quick-choices", order.name);
    assert.equal(pureChoicesStreaming.result?.items.length, 2, order.name);

    const pureFactoryStreaming = runPipeline(order.list, pureFactoryMessage, "streaming", "m-fc-stream");
    assert.equal(pureFactoryStreaming.winnerId, null, order.name);
    assert.equal(pureFactoryStreaming.result, undefined, order.name);

    const pureFactoryComplete = runPipeline(order.list, pureFactoryMessage, "complete", "m-fc");
    assert.equal(pureFactoryComplete.winnerId, mod.FACTORY_CONVERSATION_TRANSFORMER_ID, order.name);
    assert.deepEqual(
      pureFactoryComplete.result?.items.map((item) => item.kind),
      [mod.FACTORY_CONVERSATION_TEXT_KIND, mod.FACTORY_CONVERSATION_CARD_KIND, mod.FACTORY_CONVERSATION_TEXT_KIND],
      order.name,
    );

    const mixedAfter = runPipeline(order.list, mixedChoicesAfterFactory, "complete", "m-mix-after");
    assert.equal(mixedAfter.winnerId, "paseo-plus-quick-choices", order.name);
    assert.deepEqual(
      mixedAfter.result?.items.map((item) => item.kind),
      [QUICK_CHOICES_TEXT_KIND, QUICK_CHOICES_BLOCK_KIND],
      order.name,
    );
    const mixedAfterText = (mixedAfter.result?.items[0]?.data as { text: string }).text;
    assert.ok(mixedAfterText.includes("```factory"), order.name);

    const mixedBefore = runPipeline(order.list, mixedChoicesBeforeFactory, "complete", "m-mix-before");
    assert.equal(mixedBefore.winnerId, "paseo-plus-quick-choices", order.name);
    assert.deepEqual(
      mixedBefore.result?.items.map((item) => item.kind),
      [QUICK_CHOICES_BLOCK_KIND, QUICK_CHOICES_TEXT_KIND],
      order.name,
    );

    const mixedTilde = runPipeline(order.list, mixedTildeChoicesAfterFactory, "complete", "m-mix-tilde");
    assert.equal(mixedTilde.winnerId, "paseo-plus-quick-choices", order.name);
    assert.deepEqual(
      mixedTilde.result?.items.map((item) => item.kind),
      [QUICK_CHOICES_TEXT_KIND, QUICK_CHOICES_BLOCK_KIND],
      order.name,
    );

    const streamingChoices = runPipeline(order.list, streamingUnclosedChoices, "streaming", "m-qc-unclosed");
    assert.equal(streamingChoices.winnerId, "paseo-plus-quick-choices", order.name);
    assert.deepEqual(
      streamingChoices.result?.items.map((item) => item.kind),
      [QUICK_CHOICES_TEXT_KIND, QUICK_CHOICES_BLOCK_KIND],
      order.name,
    );
    assert.equal((streamingChoices.result?.items[1]?.data as { complete: boolean }).complete, false, order.name);

    const quotedChoices = runPipeline(order.list, factoryWithQuotedChoicesExample, "complete", "m-quoted");
    assert.equal(quotedChoices.winnerId, mod.FACTORY_CONVERSATION_TRANSFORMER_ID, order.name);
    assert.deepEqual(
      quotedChoices.result?.items.map((item) => item.kind),
      [mod.FACTORY_CONVERSATION_TEXT_KIND, mod.FACTORY_CONVERSATION_CARD_KIND],
      order.name,
    );
    assert.ok(
      (quotedChoices.result?.items[0]?.data as { text: string }).text.includes("> ```choices"),
      order.name,
    );

    const documentedChoices = runPipeline(order.list, factoryWithDocumentedChoicesExample, "complete", "m-doc-qc");
    assert.equal(documentedChoices.winnerId, mod.FACTORY_CONVERSATION_TRANSFORMER_ID, order.name);
    assert.deepEqual(
      documentedChoices.result?.items.map((item) => item.kind),
      [mod.FACTORY_CONVERSATION_TEXT_KIND, mod.FACTORY_CONVERSATION_CARD_KIND],
      order.name,
    );
    assert.ok(
      (documentedChoices.result?.items[0]?.data as { text: string }).text.includes("````markdown"),
      order.name,
    );
  }

  dispose();
});

test("factory timeline transformer coexists with reply blocks and with reply+choices when parser yields both", () => {
  const { mod } = createTimelineHarness();
  const replyAndFactory = [
    "```reply",
    '{"summary":"已完成工厂启动准备"}',
    "```",
    "",
    "```factory",
    '{"runId":"run-42"}',
    "```",
  ].join("\n");

  const result = mod.transformConversationTimelineMessage(replyAndFactory, "complete", parseFactoryCard, "m-rf");
  assert.ok(result);
  assert.deepEqual(
    result.items.map((item) => item.kind),
    [sharedRichReply.RICH_REPLY_BLOCK_KIND, mod.FACTORY_CONVERSATION_CARD_KIND],
  );
  assert.equal((result.items[0]?.data as { fenceIndex: number }).fenceIndex, 0);

  const customTriple = mod.transformConversationTimelineMessage(
    "ignored",
    "complete",
    () => ({
      runId: "run-42",
      before: '```reply\n{"summary":"前置摘要"}\n```',
      after: '```choices\n{"options":[{"label":"继续"}]}\n```',
    }),
    "m-triple",
  );
  assert.ok(customTriple);
  assert.deepEqual(
    customTriple.items.map((item) => item.kind),
    [sharedRichReply.RICH_REPLY_BLOCK_KIND, mod.FACTORY_CONVERSATION_CARD_KIND, QUICK_CHOICES_BLOCK_KIND],
  );
});

test("custom parser returning choices blocks in before/after emits schema-valid Quick Choices items with monotonic indices", () => {
  const { mod } = createTimelineHarness();

  const choiceCodeBefore = '{"options":[{"label":"先看摘要"},{"label":"直接执行"}]}';
  const choiceCodeAfter = '{"title":"下一步","options":[{"label":"验收合并"},{"label":"继续修改"}]}';

  const customParse: ParseFactoryCard = (): FactoryCardParseResult => ({
    runId: "run-with-choices",
    before: [
      "",
      "前置说明",
      "",
      "```choices",
      choiceCodeBefore,
      "```",
      "",
    ].join("\n"),
    after: [
      "```choices",
      choiceCodeAfter,
      "```",
      "",
      "后置提示",
    ].join("\n"),
  });

  const resultWithId = mod.transformConversationTimelineMessage("placeholder", "complete", customParse, "msg-hybrid");
  assert.ok(resultWithId);
  assert.deepEqual(resultWithId.items, [
    {
      type: "plugin",
      id: "msg-hybrid:factory-text:0",
      kind: mod.FACTORY_CONVERSATION_TEXT_KIND,
      version: 1,
      data: { text: "前置说明" },
    },
    {
      type: "plugin",
      id: "msg-hybrid:choices:0",
      kind: QUICK_CHOICES_BLOCK_KIND,
      version: QUICK_CHOICES_TIMELINE_VERSION,
      data: {
        code: choiceCodeBefore,
        complete: true,
        fenceIndex: 0,
        messageId: "msg-hybrid",
      },
    },
    {
      type: "plugin",
      id: "msg-hybrid:factory-card",
      kind: mod.FACTORY_CONVERSATION_CARD_KIND,
      version: 1,
      data: { runId: "run-with-choices" },
    },
    {
      type: "plugin",
      id: "msg-hybrid:choices:1",
      kind: QUICK_CHOICES_BLOCK_KIND,
      version: QUICK_CHOICES_TIMELINE_VERSION,
      data: {
        code: choiceCodeAfter,
        complete: true,
        fenceIndex: 1,
        messageId: "msg-hybrid",
      },
    },
    {
      type: "plugin",
      id: "msg-hybrid:factory-text:1",
      kind: mod.FACTORY_CONVERSATION_TEXT_KIND,
      version: 1,
      data: { text: "后置提示" },
    },
  ]);

  const choicesItems = resultWithId.items.filter(
    (item): item is PluginTimelineItem => item.kind === QUICK_CHOICES_BLOCK_KIND,
  );
  assert.equal(choicesItems.length, 2);
  for (const choiceItem of choicesItems) {
    const validated = quickChoicesBlockDataSchema.parse(choiceItem.data);
    assert.equal(validated.complete, true);
    const parsedSpec = parseChoicesBlock(validated.code);
    assert.equal(parsedSpec.ok, true);
  }

  const resultWithoutId = mod.transformConversationTimelineMessage("placeholder", "complete", customParse);
  assert.ok(resultWithoutId);
  assert.deepEqual(
    resultWithoutId.items.map((item) => item.id),
    [
      "factory-text:0",
      "choices-block:0",
      "factory-card:run-with-choices",
      "choices-block:1",
      "factory-text:1",
    ],
  );
  for (const item of resultWithoutId.items) {
    if (item.kind === QUICK_CHOICES_BLOCK_KIND) {
      assert.equal("messageId" in (item.data as Record<string, unknown>), false);
      quickChoicesBlockDataSchema.parse(item.data);
    }
  }

  const choicesOnlyBefore: ParseFactoryCard = (): FactoryCardParseResult => ({
    runId: "run-choices-only",
    before: ["  ", "```choices", choiceCodeBefore, "```", "  "].join("\n"),
    after: "   \n  ",
  });
  const choicesOnlyResult = mod.transformConversationTimelineMessage(
    "placeholder",
    "complete",
    choicesOnlyBefore,
    "msg-choices-only",
  );
  assert.deepEqual(
    choicesOnlyResult?.items.map((item) => ({ id: item.id, kind: item.kind })),
    [
      { id: "msg-choices-only:choices:0", kind: QUICK_CHOICES_BLOCK_KIND },
      { id: "msg-choices-only:factory-card", kind: mod.FACTORY_CONVERSATION_CARD_KIND },
    ],
  );
});

test("registered card and text renderers forward exact props, wrap card with factory store, and omit blank text", () => {
  const { mod, storeWrapCalls } = createTimelineHarness();
  const mock = createMockTimelineClient();
  const receivedCardProps: Record<string, unknown>[] = [];

  const StubCard: ComponentType<ConversationFactoryCardProps> = (props) => {
    receivedCardProps.push({ ...props });
    return {
      type: "StubConversationCard",
      props: { ...props },
      key: null,
    } as unknown as ReactElement;
  };

  const dispose = mod.registerConversationTimeline(mock.client, StubCard, parseFactoryCard);

  assert.equal(storeWrapCalls.length, 1);
  assert.equal(storeWrapCalls[0]?.client, mock.client);

  const cardRenderer = mock.renderers.find((r) => r.kind === mod.FACTORY_CONVERSATION_CARD_KIND);
  const textRenderer = mock.renderers.find((r) => r.kind === mod.FACTORY_CONVERSATION_TEXT_KIND);
  assert.ok(cardRenderer);
  assert.ok(textRenderer);
  assert.equal(cardRenderer.version, 1);
  assert.equal(textRenderer.version, 1);
  assert.equal(cardRenderer.schema, mod.factoryConversationCardDataSchema);
  assert.equal(textRenderer.schema, mod.factoryConversationTextDataSchema);

  const cardItemProps: PluginTimelineItemProps<FactoryConversationCardData> = {
    agentId: "agent-lead-1",
    item: {
      type: "plugin",
      kind: mod.FACTORY_CONVERSATION_CARD_KIND,
      version: 1,
      data: { runId: SAMPLE_UUID },
    },
    timestamp: new Date("2026-12-17T10:00:00.000Z"),
    theme: baseTheme,
    layout: { compact: false, platform: "web" },
    host: { id: "host-1", label: "local" },
  };

  const renderedCard = expandVNode({
    type: cardRenderer.Component,
    props: cardItemProps as unknown as Record<string, unknown>,
    key: null,
  }) as VNode;

  assert.equal(renderedCard.type, "FactoryStoreBoundary");
  assert.equal(renderedCard.props.client, mock.client);
  assert.equal(receivedCardProps.length, 1);
  assert.deepEqual(receivedCardProps[0], {
    agentId: "agent-lead-1",
    workspaceId: "ws-agent-lead-1",
    runId: SAMPLE_UUID,
    theme: baseTheme,
  });
  assert.deepEqual(Object.keys(receivedCardProps[0] ?? {}).sort(), ["agentId", "runId", "theme", "workspaceId"]);

  const altTheme: PluginHostProps["theme"] = {
    colors: { ...baseTheme.colors, accent: "#22C55E" },
  };
  expandVNode({
    type: cardRenderer.Component,
    props: {
      ...cardItemProps,
      agentId: "agent-lead-2",
      theme: altTheme,
      item: { ...cardItemProps.item, data: { runId: "run-second" } },
    },
    key: null,
  });
  assert.deepEqual(receivedCardProps[1], {
    agentId: "agent-lead-2",
    workspaceId: "ws-agent-lead-2",
    runId: "run-second",
    theme: altTheme,
  });

  const renderedText = expandVNode({
    type: textRenderer.Component,
    props: {
      agentId: "agent-lead-1",
      item: {
        type: "plugin",
        kind: mod.FACTORY_CONVERSATION_TEXT_KIND,
        version: 1,
        data: { text: "阶段已进入 **审核中**" },
      },
      timestamp: new Date("2026-12-17T10:00:00.000Z"),
      theme: baseTheme,
      layout: { compact: false, platform: "web" },
      host: { id: "host-1", label: "local" },
    },
    key: null,
  }) as VNode;

  assert.equal(renderedText.type, "View");
  assert.equal(renderedText.props.testID, "assistant-message");
  assert.deepEqual(renderedText.props.children, {
    type: "Markdown",
    props: { children: "阶段已进入 **审核中**" },
    key: null,
  });

  for (const blankText of ["", "   ", "\n\t \r\n"]) {
    const renderedBlank = expandVNode({
      type: textRenderer.Component,
      props: {
        agentId: "agent-lead-1",
        item: {
          type: "plugin",
          kind: mod.FACTORY_CONVERSATION_TEXT_KIND,
          version: 1,
          data: { text: blankText },
        },
        timestamp: new Date("2026-12-17T10:00:00.000Z"),
        theme: baseTheme,
        layout: { compact: false, platform: "web" },
        host: { id: "host-1", label: "local" },
      },
      key: null,
    });
    assert.equal(renderedBlank, null, `Expected null for blank text ${JSON.stringify(blankText)}`);
  }

  dispose();
});

test("registerConversationTimeline registers cleanly, disposes idempotently in LIFO order, and rolls back on partial failure", () => {
  const { mod } = createTimelineHarness();

  const mock = createMockTimelineClient({ asyncCleanup: true });
  const dispose = mod.registerConversationTimeline(mock.client, () => null, parseFactoryCard);

  assert.deepEqual(mock.events, [
    `register:renderer:${mod.FACTORY_CONVERSATION_CARD_KIND}`,
    `register:renderer:${mod.FACTORY_CONVERSATION_TEXT_KIND}`,
    `register:transformer:${mod.FACTORY_CONVERSATION_TRANSFORMER_ID}`,
  ]);

  const transformer = mock.transformers[0];
  assert.ok(transformer);
  assert.equal(transformer.id, mod.FACTORY_CONVERSATION_TRANSFORMER_ID);
  assert.deepEqual(transformer.query, { itemType: "assistant_message" });

  const delegated = transformer.transform({
    item: {
      type: "assistant_message",
      text: `说明\n\n\`\`\`factory\n{"runId":"${SAMPLE_UUID}"}\n\`\`\``,
      messageId: "msg-del-1",
    } as Parameters<AssistantTransformer["transform"]>[0]["item"],
    phase: "complete",
  });
  assert.deepEqual(
    delegated?.items.map((item) => ({ id: item.id, kind: item.kind })),
    [
      { id: "msg-del-1:factory-text:0", kind: mod.FACTORY_CONVERSATION_TEXT_KIND },
      { id: "msg-del-1:factory-card", kind: mod.FACTORY_CONVERSATION_CARD_KIND },
    ],
  );

  dispose();
  assert.deepEqual(mock.events, [
    `register:renderer:${mod.FACTORY_CONVERSATION_CARD_KIND}`,
    `register:renderer:${mod.FACTORY_CONVERSATION_TEXT_KIND}`,
    `register:transformer:${mod.FACTORY_CONVERSATION_TRANSFORMER_ID}`,
    `cleanup:transformer:${mod.FACTORY_CONVERSATION_TRANSFORMER_ID}`,
    `cleanup:renderer:${mod.FACTORY_CONVERSATION_TEXT_KIND}`,
    `cleanup:renderer:${mod.FACTORY_CONVERSATION_CARD_KIND}`,
  ]);

  dispose();
  dispose();
  assert.equal(mock.events.length, 6);

  const failFirst = createMockTimelineClient({ failAtRegistration: 1 });
  assert.throws(
    () => mod.registerConversationTimeline(failFirst.client, () => null, parseFactoryCard),
    /renderer registration failed at #1/,
  );
  assert.deepEqual(failFirst.events, [`register:renderer:${mod.FACTORY_CONVERSATION_CARD_KIND}`]);

  const failSecond = createMockTimelineClient({ failAtRegistration: 2 });
  assert.throws(
    () => mod.registerConversationTimeline(failSecond.client, () => null, parseFactoryCard),
    /renderer registration failed at #2/,
  );
  assert.deepEqual(failSecond.events, [
    `register:renderer:${mod.FACTORY_CONVERSATION_CARD_KIND}`,
    `register:renderer:${mod.FACTORY_CONVERSATION_TEXT_KIND}`,
    `cleanup:renderer:${mod.FACTORY_CONVERSATION_CARD_KIND}`,
  ]);

  const failThird = createMockTimelineClient({ failAtRegistration: 3 });
  assert.throws(
    () => mod.registerConversationTimeline(failThird.client, () => null, parseFactoryCard),
    /transformer registration failed at #3/,
  );
  assert.deepEqual(failThird.events, [
    `register:renderer:${mod.FACTORY_CONVERSATION_CARD_KIND}`,
    `register:renderer:${mod.FACTORY_CONVERSATION_TEXT_KIND}`,
    `register:transformer:${mod.FACTORY_CONVERSATION_TRANSFORMER_ID}`,
    `cleanup:renderer:${mod.FACTORY_CONVERSATION_TEXT_KIND}`,
    `cleanup:renderer:${mod.FACTORY_CONVERSATION_CARD_KIND}`,
  ]);
});

test("factory-panel timeline integration transforms completed blocks, skips streaming, and wires wrapped panel renderer", () => {
  const { mod, storeWrapCalls } = createTimelineHarness();
  const mock = createMockTimelineClient();
  const panelCalls: ConversationFactoryPanelProps[] = [];
  const Panel: ComponentType<ConversationFactoryPanelProps> = (props) => {
    panelCalls.push(props);
    return { type: "StubPanel", props, key: null } as unknown as ReactElement;
  };

  const dispose = mod.registerConversationTimeline(
    mock.client,
    () => null,
    parseFactoryCard,
    Panel,
    parseFactoryPanel,
  );

  const text = [
    "已汇总工厂待处理任务：",
    "",
    "```factory-panel",
    '{"view":"waiting","title":"待处理清单"}',
    "```",
    "",
    "请直接点击处理。",
  ].join("\n");

  const transformer = mock.transformers[0]!;
  assert.equal(
    transformer.transform({
      item: { type: "assistant_message", text, messageId: "msg-p-1" },
      phase: "streaming",
    } as never),
    undefined,
  );

  const transformed = transformer.transform({
    item: { type: "assistant_message", text, messageId: "msg-p-1" },
    phase: "complete",
  } as never);
  assert.ok(transformed);
  assert.deepEqual(
    transformed.items.map((item) => ({ id: item.id, kind: item.type === "plugin" ? item.kind : item.type })),
    [
      { id: "msg-p-1:factory-text:0", kind: mod.FACTORY_CONVERSATION_TEXT_KIND },
      { id: "msg-p-1:factory-panel", kind: mod.FACTORY_CONVERSATION_PANEL_KIND },
      { id: "msg-p-1:factory-text:1", kind: mod.FACTORY_CONVERSATION_TEXT_KIND },
    ],
  );

  const withChoices = [
    "先勾选面板里的过期卡片：",
    "",
    "```factory-panel",
    '{"runIds":["run-1"],"title":"待清理"}',
    "```",
    "",
    "再选下一步：",
    "",
    "```choices",
    '{"title":"下一步","options":[{"key":"A","label":"继续"}]}',
    "```",
  ].join("\n");
  const transformedWithChoices = transformer.transform({
    item: { type: "assistant_message", text: withChoices, messageId: "msg-p-2" },
    phase: "complete",
  } as never);
  assert.ok(transformedWithChoices);
  assert.deepEqual(
    transformedWithChoices.items.map((item) => ({ id: item.id, kind: item.type === "plugin" ? item.kind : item.type })),
    [
      { id: "msg-p-2:factory-text:0", kind: mod.FACTORY_CONVERSATION_TEXT_KIND },
      { id: "msg-p-2:factory-panel", kind: mod.FACTORY_CONVERSATION_PANEL_KIND },
      { id: "msg-p-2:factory-text:1", kind: mod.FACTORY_CONVERSATION_TEXT_KIND },
      { id: "msg-p-2:choices:0", kind: "paseo-plus-choices-block" },
    ],
  );

  const panelRenderer = mock.renderers.find((r) => r.kind === mod.FACTORY_CONVERSATION_PANEL_KIND);
  assert.ok(panelRenderer);
  assert.equal(storeWrapCalls.length, 2);
  const rendered = expandVNode(
    (panelRenderer.Component as (props: PluginTimelineItemProps<FactoryConversationPanelData>) => unknown)({
      agentId: "agent-human",
      item: transformed.items[1] as never,
      theme: baseTheme,
    } as never),
  );
  assert.ok(rendered);
  assert.deepEqual(panelCalls, [
    {
      agentId: "agent-human",
      workspaceId: "ws-agent-human",
      spec: { view: "waiting", title: "待处理清单" },
      theme: baseTheme,
    },
  ]);

  dispose();
  assert.deepEqual(mock.events, [
    `register:renderer:${mod.FACTORY_CONVERSATION_CARD_KIND}`,
    `register:renderer:${mod.FACTORY_CONVERSATION_PANEL_KIND}`,
    `register:renderer:${mod.FACTORY_CONVERSATION_TEXT_KIND}`,
    `register:transformer:${mod.FACTORY_CONVERSATION_TRANSFORMER_ID}`,
    `cleanup:transformer:${mod.FACTORY_CONVERSATION_TRANSFORMER_ID}`,
    `cleanup:renderer:${mod.FACTORY_CONVERSATION_TEXT_KIND}`,
    `cleanup:renderer:${mod.FACTORY_CONVERSATION_PANEL_KIND}`,
    `cleanup:renderer:${mod.FACTORY_CONVERSATION_CARD_KIND}`,
  ]);
});
