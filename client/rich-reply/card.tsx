import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon, Markdown } from "@getpaseo/plugin/client/ui";
import { Fragment, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  extractReadableReplyFallback,
  parseRichReplyBlock,
  parseStreamingRichReplyBlock,
  type NormalizedReplyCallout,
  type NormalizedReplyMetric,
  type NormalizedReplySection,
  type NormalizedRichReplySpec,
  type ReplyCalloutTone,
  type RichReplyBlockData,
} from "../../shared/rich-reply";
import { Badge, Card, row } from "../ui/primitives";
import { createUiTokens, font, space } from "../ui/tokens";
import {
  areAllRichReplySectionsExpanded,
  buildRichReplyStorageKey,
  createRichReplyExpandedState,
  formatSectionMarkdown,
  mergeRichReplyExpandedState,
  setAllRichReplySectionsExpanded,
  toggleRichReplySection,
  type RichReplyExpandedMap,
} from "./model";

function calloutIconName(tone: ReplyCalloutTone): string {
  switch (tone) {
    case "success":
      return "CheckCircle2";
    case "warning":
      return "AlertTriangle";
    case "danger":
      return "OctagonAlert";
    default:
      return "Info";
  }
}

function MetricStrip({ theme, metrics }: { theme: PluginTheme; metrics: readonly NormalizedReplyMetric[] }) {
  const t = createUiTokens(theme);
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
      {metrics.map((metric, idx) => {
        const valueColor =
          metric.tone === "warning" || metric.tone === "danger"
            ? t.statusTones[metric.tone]
            : t.foreground;
        return (
          <Fragment key={`metric:${idx}:${metric.label}`}>
            {idx > 0 ? <Text style={{ color: t.muted, fontSize: 13 }}>·</Text> : null}
            <Text style={{ fontSize: 13, lineHeight: 19 }}>
              <Text style={{ color: t.muted }}>{metric.label} </Text>
              <Text style={{ color: valueColor, fontWeight: "600" }}>{metric.value}</Text>
            </Text>
          </Fragment>
        );
      })}
    </View>
  );
}

function CalloutRow({ theme, callout }: { theme: PluginTheme; callout: NormalizedReplyCallout }) {
  const t = createUiTokens(theme);
  const emphasized = callout.tone === "warning" || callout.tone === "danger";
  const iconColor =
    callout.tone === "info" ? t.muted : t.statusTones[callout.tone];
  const content = callout.title ? `**${callout.title}**：${callout.body}` : callout.body;

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "flex-start",
        gap: space.sm,
        paddingVertical: 2,
        ...(emphasized
          ? {
              borderLeftWidth: 2,
              borderLeftColor: iconColor,
              paddingLeft: 10,
            }
          : {}),
      }}
    >
      <View style={{ paddingTop: 3, flexShrink: 0 }}>
        <Icon name={calloutIconName(callout.tone)} size={15} color={iconColor} />
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Markdown>{content}</Markdown>
      </View>
    </View>
  );
}

function SectionRow({
  theme,
  section,
  expanded,
  onToggle,
}: {
  theme: PluginTheme;
  section: NormalizedReplySection;
  expanded: boolean;
  onToggle(): void;
}) {
  const t = createUiTokens(theme);
  const markdown = useMemo(
    () => (expanded ? formatSectionMarkdown(section.body, section.items) : ""),
    [expanded, section.body, section.items],
  );

  return (
    <View
      style={{
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: t.border,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={onToggle}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: space.sm,
          minHeight: 44,
          paddingVertical: space.sm,
          opacity: pressed ? 0.72 : 1,
        })}
      >
        <Text
          style={{
            color: t.foreground,
            fontSize: font.body,
            fontWeight: "600",
            flex: 1,
            minWidth: 0,
            lineHeight: 20,
          }}
        >
          {section.title}
        </Text>
        <Icon name={expanded ? "ChevronUp" : "ChevronDown"} size={16} color={t.muted} />
      </Pressable>

      {expanded && markdown.length > 0 ? (
        <View style={{ paddingBottom: space.md, minWidth: 0 }}>
          <Markdown>{markdown}</Markdown>
        </View>
      ) : null}
    </View>
  );
}

export function RichReplyCardContent({
  spec,
  code,
  stateKey,
  compact,
  streaming,
  incomplete = false,
  theme,
}: {
  spec: NormalizedRichReplySpec;
  code: string;
  stateKey: string;
  compact: boolean;
  streaming: boolean;
  incomplete?: boolean;
  theme: PluginTheme;
}) {
  const t = createUiTokens(theme);
  const [syncedKey, setSyncedKey] = useState(stateKey);
  const [syncedCode, setSyncedCode] = useState(code);
  const [expanded, setExpanded] = useState<RichReplyExpandedMap>(() =>
    createRichReplyExpandedState(spec),
  );

  if (syncedKey !== stateKey || syncedCode !== code) {
    setSyncedKey(stateKey);
    const continuedStream = streaming || code.startsWith(syncedCode);
    if (syncedCode !== code) {
      setSyncedCode(code);
      setExpanded((current) =>
        continuedStream ? mergeRichReplyExpandedState(current, spec) : createRichReplyExpandedState(spec),
      );
    }
  }

  const allExpanded = areAllRichReplySectionsExpanded(expanded, spec);
  const showHeader = Boolean(spec.title) || Boolean(spec.status);
  const showSectionsToolbar = spec.sections.length >= 3;
  const statusColor =
    spec.tone === "neutral" || spec.tone === "info" ? undefined : t.statusTones[spec.tone];

  return (
    <Card
      theme={theme}
      compact={compact}
      style={{
        marginVertical: space.xs,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: t.border,
        gap: compact ? 10 : space.md,
      }}
    >
      {showHeader ? (
        <View style={{ ...row, justifyContent: "space-between", alignItems: "center", gap: space.sm }}>
          {spec.title ? (
            <Text
              style={{
                color: t.foreground,
                fontSize: font.title,
                fontWeight: "600",
                flexShrink: 1,
                lineHeight: 22,
              }}
            >
              {spec.title}
            </Text>
          ) : null}
          {spec.status ? (
            <Badge
              theme={theme}
              tone={statusColor ? undefined : "muted"}
              color={statusColor}
              label={spec.status}
            />
          ) : null}
        </View>
      ) : null}

      {spec.summary ? (
        <View style={{ minWidth: 0 }}>
          <Markdown>{spec.summary}</Markdown>
        </View>
      ) : null}

      {spec.metrics.length > 0 ? <MetricStrip theme={theme} metrics={spec.metrics} /> : null}

      {spec.callouts.length > 0 ? (
        <View style={{ gap: space.sm }}>
          {spec.callouts.map((callout, idx) => (
            <CalloutRow key={`callout:${idx}`} theme={theme} callout={callout} />
          ))}
        </View>
      ) : null}

      {spec.sections.length > 0 ? (
        <View style={{ gap: 0 }}>
          {showSectionsToolbar ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                minHeight: 32,
                paddingBottom: space.xs,
              }}
            >
              <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>详情</Text>
              <Pressable
                accessibilityRole="button"
                hitSlop={8}
                onPress={() => setExpanded(setAllRichReplySectionsExpanded(spec, !allExpanded))}
                style={({ pressed }) => ({
                  minHeight: 28,
                  justifyContent: "center",
                  opacity: pressed ? 0.7 : 1,
                })}
              >
                <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>
                  {allExpanded ? "全部收起" : "全部展开"}
                </Text>
              </Pressable>
            </View>
          ) : null}
          {spec.sections.map((section) => (
            <SectionRow
              key={section.id}
              theme={theme}
              section={section}
              expanded={expanded[section.id] ?? !section.collapsed}
              onToggle={() =>
                setExpanded((current) => toggleRichReplySection(current, spec, section.id))
              }
            />
          ))}
        </View>
      ) : null}

      {spec.footer ? (
        <Text selectable style={{ color: t.muted, fontSize: font.small, lineHeight: 18 }}>
          {spec.footer}
        </Text>
      ) : null}

      {streaming ? (
        <Text style={{ color: t.muted, fontSize: font.small }}>正在生成…</Text>
      ) : incomplete ? (
        <Text style={{ color: t.muted, fontSize: font.small }}>部分内容未完整解析</Text>
      ) : null}
    </Card>
  );
}

export function RichReplyBlockItem({
  agentId,
  item,
  timestamp,
  layout,
  theme,
}: PluginTimelineItemProps<RichReplyBlockData>) {
  const { code, complete, fenceIndex, messageId } = item.data;
  const stateKey = buildRichReplyStorageKey(agentId, messageId, timestamp, fenceIndex);
  const parsed = useMemo(
    () => (complete ? parseRichReplyBlock(code) : parseStreamingRichReplyBlock(code)),
    [code, complete],
  );
  const recoveredPartial = useMemo(
    () => (complete && !parsed.ok ? parseStreamingRichReplyBlock(code) : null),
    [code, complete, parsed.ok],
  );
  const fallbackMarkdown = useMemo(
    () => (complete && !parsed.ok && !recoveredPartial?.ok ? extractReadableReplyFallback(code) : ""),
    [code, complete, parsed.ok, recoveredPartial],
  );
  const lastGoodRef = useRef<{ scope: string; spec: NormalizedRichReplySpec; code: string } | null>(null);
  const streamScope = `${agentId}:${fenceIndex}`;

  if (parsed.ok) {
    lastGoodRef.current = { scope: streamScope, spec: parsed.spec, code };
  }

  if (!complete) {
    const shown =
      parsed.ok
        ? { spec: parsed.spec, code }
        : lastGoodRef.current?.scope === streamScope && code.startsWith(lastGoodRef.current.code)
          ? lastGoodRef.current
          : null;

    if (shown) {
      return (
        <RichReplyCardContent
          spec={shown.spec}
          code={shown.code}
          stateKey={stateKey}
          compact={layout.compact}
          streaming
          theme={theme}
        />
      );
    }

    const t = createUiTokens(theme);
    return (
      <Card
        theme={theme}
        compact={layout.compact}
        style={{
          marginVertical: space.xs,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: t.border,
        }}
      >
        <View style={{ ...row, gap: space.sm }}>
          <Icon name="LayoutList" size={15} color={t.muted} />
          <Text style={{ color: t.muted, fontSize: font.small }}>正在整理结构化回复…</Text>
        </View>
      </Card>
    );
  }

  if (!parsed.ok) {
    const fromStream =
      lastGoodRef.current?.scope === streamScope && code.startsWith(lastGoodRef.current.code)
        ? lastGoodRef.current
        : null;
    if (fromStream) {
      return (
        <RichReplyCardContent
          spec={fromStream.spec}
          code={fromStream.code}
          stateKey={stateKey}
          compact={layout.compact}
          streaming={false}
          incomplete
          theme={theme}
        />
      );
    }

    if (recoveredPartial?.ok) {
      return (
        <RichReplyCardContent
          spec={recoveredPartial.spec}
          code={code}
          stateKey={stateKey}
          compact={layout.compact}
          streaming={false}
          incomplete
          theme={theme}
        />
      );
    }

    if (!fallbackMarkdown) {
      return null;
    }

    return (
      <View testID="assistant-message">
        <Markdown>{fallbackMarkdown}</Markdown>
      </View>
    );
  }

  return (
    <RichReplyCardContent
      spec={parsed.spec}
      code={code}
      stateKey={stateKey}
      compact={layout.compact}
      streaming={false}
      theme={theme}
    />
  );
}
