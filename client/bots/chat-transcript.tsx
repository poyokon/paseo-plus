import type { PluginTheme } from "@getpaseo/plugin";
import { FlatList, Icon, Markdown } from "@getpaseo/plugin/client/ui";
import { type ReactNode, memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type FlatList as NativeFlatList,
  type LayoutChangeEvent,
  type ListRenderItemInfo,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { Button, Notice } from "../ui/primitives";
import { createUiTokens, font, radius, space } from "../ui/tokens";
import type { ChatMessage as ChatTranscriptMessage } from "./chat-display";

export type { ChatTranscriptMessage };

export type ChatTranscriptProps = {
  foldState?: ReadonlySet<string>;
  theme: PluginTheme;
  messages: readonly ChatTranscriptMessage[];
  loading: boolean;
  error?: string;
  onRetry?: () => void;
  onLoadOlder?: () => void;
  loadingOlder?: boolean;
  botName: string;
  renderAssistant?(message: ChatTranscriptMessage, compact: boolean): ReactNode;
  actions?(message: ChatTranscriptMessage): ReactNode;
  empty?: ReactNode;
};

type TranscriptRowItem = {
  message: ChatTranscriptMessage;
  gapAbove: number;
};

type RowContext = Pick<ChatTranscriptProps, "renderAssistant" | "actions"> & {
  theme: PluginTheme;
  botName: string;
  compact: boolean;
  beforeToggle(): void;
};

type OlderAnchorState = {
  active: boolean;
  baselineHeight: number;
  baselineFirstId: string | null;
  baselineLastId: string | null;
  wasLoading: boolean;
  prepended: boolean;
};

const EMPTY_OLDER_ANCHOR: OlderAnchorState = {
  active: false,
  baselineHeight: 0,
  baselineFirstId: null,
  baselineLastId: null,
  wasLoading: false,
  prepended: false,
};

const WEB_NEAR_BOTTOM_PX = 64;
const NATIVE_NEAR_BOTTOM_PX = 32;
const CONTENT_MAX_WIDTH = 820;
const COMPACT_WIDTH_BREAKPOINT = 520;
const TOOL_SUMMARY_EXPAND_LENGTH = 72;
const CODE_FONT_SIZE = 13;
const MONO_FONT = Platform.OS === "ios" ? "Menlo" : "monospace";
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

function summarizeToolText(text: string): { summary: string; hasDetails: boolean } {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    return { summary: "工具调用", hasDetails: false };
  }
  const lines = normalized.split("\n");
  const firstLine = (lines.find((line) => line.trim().length > 0) ?? normalized).trim();
  const hasDetails = lines.length > 1 || firstLine.length > TOOL_SUMMARY_EXPAND_LENGTH;
  return { summary: firstLine, hasDetails };
}

function buildRows(messages: readonly ChatTranscriptMessage[]): TranscriptRowItem[] {
  const rows: TranscriptRowItem[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]!;
    const previous = i > 0 ? messages[i - 1] : undefined;
    const gapAbove = !previous
      ? 0
      : previous.role === message.role && (message.role === "tool" || message.role === "system")
        ? space.xs
        : previous.role === message.role
          ? space.sm
          : space.md;
    rows.push({ message, gapAbove });
  }
  return rows;
}

const ToolMessageRow = memo(function ToolMessageRow({
  message,
  context,
}: {
  message: ChatTranscriptMessage;
  context: RowContext;
}) {
  const t = createUiTokens(context.theme);
  const [expanded, setExpanded] = useState(false);
  const { summary, hasDetails } = useMemo(() => summarizeToolText(message.text), [message.text]);
  const group = message.group;
  const danger = message.tool?.status === "failed";
  const color = danger ? t.statusTones.danger : message.tool?.status === "canceled" ? t.statusTones.warning : t.muted;
  const open = group?.expanded ?? expanded;
  const interactive = !!group || hasDetails;
  return (
    <View style={{ width: "100%", minWidth: 0, gap: space.xs }}>
      <Pressable
        accessibilityRole={interactive ? "button" : "text"}
        accessibilityState={interactive ? { expanded: open } : undefined}
        accessibilityLabel={group ? summary : "工具详情：" + summary}
        disabled={!interactive}
        onPress={() => {
          context.beforeToggle();
          if (group) group.toggle();
          else setExpanded(value => !value);
        }}
        style={({ pressed }) => ({
          flexDirection: "row", alignItems: "center", gap: space.sm, alignSelf: "flex-start",
          maxWidth: "100%", minHeight: context.compact ? 40 : 30, paddingVertical: space.xs,
          borderRadius: radius.medium, backgroundColor: pressed ? t.surface2 : "transparent",
        })}>
        {message.pending ? <ActivityIndicator size="small" color={color} /> :
          <Icon name={danger ? "TriangleAlert" : group ? "Layers" : "Wrench"} size={14} color={color} />}
        <Text numberOfLines={danger ? 2 : 1} style={{ color, fontSize: font.small, flexShrink: 1 }}>{summary}</Text>
        {interactive && <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={color} />}
      </Pressable>
      {!group && hasDetails && expanded ? (
        <View
          style={{
            width: "100%",
            minWidth: 0,
            backgroundColor: t.surface1,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: t.border,
            borderRadius: radius.medium,
            padding: space.sm,
          }}
        >
          <Text
            selectable
            style={{
              color: t.foreground,
              fontFamily: MONO_FONT,
              fontSize: CODE_FONT_SIZE,
              lineHeight: Math.round(CODE_FONT_SIZE * 1.45),
              flexShrink: 1,
            }}
          >
            {message.text}
          </Text>
        </View>
      ) : null}
    </View>
  );
});

const TranscriptRow = memo(function TranscriptRow({
  message,
  gapAbove,
  context,
}: {
  message: ChatTranscriptMessage;
  gapAbove: number;
  context: RowContext;
}) {
  const t = createUiTokens(context.theme);

  if (message.role === "user") {
    return (
      <View
        style={{
          marginTop: gapAbove,
          width: "100%",
          maxWidth: CONTENT_MAX_WIDTH,
          alignSelf: "center",
          alignItems: "flex-end",
          minWidth: 0,
          gap: space.xs,
        }}
      >
        <View
          accessibilityLabel="你的消息"
          style={{
            maxWidth: context.compact ? "88%" : "78%",
            minWidth: 0,
            backgroundColor: t.surface2,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: t.border,
            borderRadius: radius.large,
            borderBottomRightRadius: radius.small,
            paddingHorizontal: space.md,
            paddingVertical: space.sm,
            gap: space.xs,
            opacity: message.pending ? 0.72 : 1,
          }}
        >
          {message.imageCount ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
              <Icon name="Image" size={16} color={t.muted} />
              <Text style={{ color: t.muted, fontSize: font.small, flexShrink: 1 }}>
                {`${message.imageCount} 张图片 · 当前会话记录不提供预览`}
              </Text>
            </View>
          ) : null}
          {message.text.trim() ? <Text
            selectable
            style={{
              color: t.foreground,
              fontSize: font.body,
              lineHeight: Math.round(font.body * 1.48),
              flexShrink: 1,
            }}
          >
            {message.text}
          </Text> : null}
        </View>
        {context.actions?.(message)}
        {message.pending ? (
          <Text style={{ color: t.muted, fontSize: font.small }}>{message.delivery ?? "发送中…"}</Text>
        ) : null}
      </View>
    );
  }

  if (message.role === "assistant") {
    const emptyPending = message.pending && message.text.trim().length === 0;
    return (
      <View
        accessibilityLabel={`${context.botName} 的回复`}
        style={{
          marginTop: gapAbove,
          width: "100%",
          maxWidth: CONTENT_MAX_WIDTH,
          alignSelf: "center",
          alignItems: "flex-start",
          minWidth: 0,
          opacity: message.pending ? 0.85 : 1,
          gap: space.xs,
        }}
      >
        {emptyPending ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.xs }}>
            <ActivityIndicator size="small" color={t.muted} />
            <Text style={{ color: t.muted, fontSize: font.small }}>正在生成…</Text>
          </View>
        ) : (
          <View style={{ width: "100%", minWidth: 0, flexShrink: 1 }}>
            {context.renderAssistant?.(message, context.compact) ?? <Markdown>{message.text}</Markdown>}
          </View>
        )}
        {context.actions?.(message)}
        {message.pending && !emptyPending ? (
          <Text style={{ color: t.muted, fontSize: font.small }}>生成中…</Text>
        ) : null}
      </View>
    );
  }

  if (message.role === "tool") {
    return (
      <View
        style={{
          marginTop: gapAbove,
          width: "100%",
          maxWidth: CONTENT_MAX_WIDTH,
          alignSelf: "center",
          minWidth: 0,
        }}
      >
        <ToolMessageRow message={message} context={context} />
      </View>
    );
  }

  return (
    <View
      accessibilityLabel="系统消息"
      style={{
        marginTop: gapAbove,
        width: "100%",
        maxWidth: CONTENT_MAX_WIDTH,
        alignSelf: "center",
        alignItems: "center",
        paddingVertical: space.xs,
        minWidth: 0,
      }}
    >
      <Text
        selectable
        style={{
          maxWidth: "92%",
          color: t.muted,
          fontSize: font.small,
          lineHeight: Math.round(font.small * 1.45),
          textAlign: "center",
          flexShrink: 1,
        }}
      >
        {message.text}
      </Text>
    </View>
  );
});

export function ChatTranscript({
  theme,
  messages,
  loading,
  error,
  onRetry,
  onLoadOlder,
  loadingOlder = false, actions, renderAssistant, empty,
  botName, foldState,
}: ChatTranscriptProps) {
  const t = createUiTokens(theme);
  const inverted = Platform.OS !== "web";
  const nearThreshold = inverted ? NATIVE_NEAR_BOTTOM_PX : WEB_NEAR_BOTTOM_PX;
  const listRef = useRef<NativeFlatList<TranscriptRowItem>>(null);
  const [measuredWidth, setMeasuredWidth] = useState(0);
  const compact = measuredWidth > 0 && measuredWidth < COMPACT_WIDTH_BREAKPOINT;

  const [nearBottom, setNearBottom] = useState(true);
  const resizingFold = useRef(false);
  const lastFoldState = useRef(foldState);
  const nearBottomRef = useRef(true);
  const initialFollowRef = useRef(!inverted);
  const jumpingToBottomRef = useRef(false);
  const metricsRef = useRef({ offset: 0, content: 0, viewport: 0 });
  const olderAnchorRef = useRef<OlderAnchorState>({ ...EMPTY_OLDER_ANCHOR });
  const firstMessageId = messages.length > 0 ? messages[0]!.id : null;
  const lastMessageId = messages.length > 0 ? messages[messages.length - 1]!.id : null;
  const messageCount = messages.length;

  useLayoutEffect(() => {
    const anchor = olderAnchorRef.current;
    if (!anchor.active) return;
    if (messageCount === 0 || nearBottomRef.current) {
      olderAnchorRef.current = { ...EMPTY_OLDER_ANCHOR };
      return;
    }
    if (firstMessageId !== anchor.baselineFirstId) {
      anchor.prepended = true;
    }
    if (loadingOlder) {
      anchor.wasLoading = true;
      return;
    }
    if (!anchor.prepended && (anchor.wasLoading || Boolean(error) || lastMessageId !== anchor.baselineLastId)) {
      olderAnchorRef.current = { ...EMPTY_OLDER_ANCHOR };
      return;
    }
    anchor.wasLoading = false;
  }, [error, firstMessageId, lastMessageId, loadingOlder, messageCount]);

  const rows = useMemo(() => buildRows(messages), [messages]);
  const data = useMemo(() => (inverted ? [...rows].reverse() : rows), [inverted, rows]);

  const setNearBottomState = useCallback((value: boolean) => {
    nearBottomRef.current = value;
    setNearBottom((current) => (current === value ? current : value));
  }, []);

  const stopAutoFollow = useCallback(() => {
    initialFollowRef.current = false;
    jumpingToBottomRef.current = false;
  }, []);

  const scrollToBottom = useCallback(
    (animated: boolean) => {
      initialFollowRef.current = false;
      olderAnchorRef.current = { ...EMPTY_OLDER_ANCHOR };
      jumpingToBottomRef.current = animated;
      setNearBottomState(true);
      if (inverted) {
        listRef.current?.scrollToOffset({ offset: 0, animated });
      } else {
        listRef.current?.scrollToEnd({ animated });
      }
    },
    [inverted, setNearBottomState],
  );

  const handleLoadOlder = useCallback(() => {
    if (!onLoadOlder || loadingOlder) return;
    stopAutoFollow();
    if (!inverted && !nearBottomRef.current && metricsRef.current.content > 0) {
      olderAnchorRef.current = {
        active: true,
        baselineHeight: metricsRef.current.content,
        baselineFirstId: firstMessageId,
        baselineLastId: lastMessageId,
        wasLoading: false,
        prepended: false,
      };
    } else {
      olderAnchorRef.current = { ...EMPTY_OLDER_ANCHOR };
    }
    onLoadOlder();
  }, [firstMessageId, inverted, lastMessageId, loadingOlder, onLoadOlder, stopAutoFollow]);

  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, contentSize: nextContent, layoutMeasurement } = event.nativeEvent;
      metricsRef.current = {
        offset: contentOffset.y,
        content: nextContent.height,
        viewport: layoutMeasurement.height,
      };
      const distance = inverted
        ? Math.max(0, contentOffset.y)
        : Math.max(0, nextContent.height - (contentOffset.y + layoutMeasurement.height));
      const isNear = distance <= nearThreshold;
      if (jumpingToBottomRef.current) {
        if (isNear) {
          jumpingToBottomRef.current = false;
          setNearBottomState(true);
        }
        return;
      }
      if (!initialFollowRef.current || isNear) {
        if (isNear && olderAnchorRef.current.active) {
          olderAnchorRef.current = { ...EMPTY_OLDER_ANCHOR };
        }
        setNearBottomState(isNear);
      }
    },
    [inverted, nearThreshold, setNearBottomState],
  );

  const handleContentSizeChange = useCallback(
    (_width: number, height: number) => {
      const previous = metricsRef.current.content;
      metricsRef.current.content = height;

      if (inverted) return;
      const { viewport, offset } = metricsRef.current;
      if (resizingFold.current && height !== previous) {
        resizingFold.current = false;
        olderAnchorRef.current = { ...EMPTY_OLDER_ANCHOR };
        setNearBottomState(height - viewport - offset <= nearThreshold);
        return;
      }
      if (height <= viewport) setNearBottomState(true);

      const anchor = olderAnchorRef.current;
      if (anchor.active) {
        if (nearBottomRef.current) {
          olderAnchorRef.current = { ...EMPTY_OLDER_ANCHOR };
        } else if (anchor.prepended) {
          const delta = height - anchor.baselineHeight;
          olderAnchorRef.current = { ...EMPTY_OLDER_ANCHOR };
          if (delta > 0 && previous > 0) {
            const offset = Math.max(0, metricsRef.current.offset + delta);
            listRef.current?.scrollToOffset({ offset, animated: false });
            metricsRef.current.offset = offset;
          }
          return;
        } else {
          return;
        }
      }

      if ((initialFollowRef.current || nearBottomRef.current) && height !== previous) {
        listRef.current?.scrollToEnd({ animated: false });
      }
    },
    [inverted, nearThreshold, setNearBottomState],
  );

  const handleListLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { width, height } = event.nativeEvent.layout;
      metricsRef.current.viewport = height;
      if (width > 0) {
        setMeasuredWidth((current) => (current === width ? current : width));
      }
      if (!inverted && !resizingFold.current && (initialFollowRef.current || nearBottomRef.current) && messages.length > 0) {
        listRef.current?.scrollToEnd({ animated: false });
      }
    },
    [inverted, messages.length],
  );

  const beforeToggle = useCallback(() => {
    if (inverted) return;
    stopAutoFollow();
    resizingFold.current = true;
  }, [inverted, stopAutoFollow]);
  useLayoutEffect(() => {
    if (lastFoldState.current !== foldState) {
      lastFoldState.current = foldState;
      beforeToggle();
    }
  }, [foldState, beforeToggle]);
  const rowContext = useMemo<RowContext>(
    () => ({ theme, botName, compact, actions, renderAssistant, beforeToggle }),
    [theme, botName, compact, actions, renderAssistant, beforeToggle],
  );

  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<TranscriptRowItem>) => (
      <TranscriptRow message={item.message} gapAbove={item.gapAbove} context={rowContext} />
    ),
    [rowContext],
  );

  const keyExtractor = useCallback((item: TranscriptRowItem) => item.message.id, []);

  const topChrome = useMemo(() => {
    if (messages.length === 0) return null;
    const refreshingNode = loading ? (
      <View
        accessibilityLabel="正在同步消息"
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: space.sm,
          paddingVertical: space.sm,
        }}
      >
        <ActivityIndicator size="small" color={t.muted} />
        <Text style={{ color: t.muted, fontSize: font.small }}>正在刷新…</Text>
      </View>
    ) : null;
    const historyNode = loadingOlder ? (
      <View
        accessibilityLabel="正在加载更早消息"
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: space.sm,
          paddingVertical: space.md,
        }}
      >
        <ActivityIndicator size="small" color={t.muted} />
        <Text style={{ color: t.muted, fontSize: font.small }}>正在加载更早消息…</Text>
      </View>
    ) : onLoadOlder ? (
      <View style={{ alignItems: "center", paddingBottom: space.md, paddingTop: space.xs }}>
        <Button
          theme={theme}
          size="sm"
          variant="ghost"
          icon="History"
          label="加载更早消息"
          accessibilityLabel="加载更早消息"
          onPress={handleLoadOlder}
        />
      </View>
    ) : null;
    if (!refreshingNode && !historyNode) return null;
    return (
      <View>
        {historyNode}
        {refreshingNode}
      </View>
    );
  }, [handleLoadOlder, loading, loadingOlder, messages.length, onLoadOlder, t.muted, theme]);

  const emptyContent = useMemo(() => {
    if (loading) {
      return (
        <View
          accessibilityLabel={`正在加载 ${botName} 的消息`}
          style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: space.sm, padding: space.xl }}
        >
          <ActivityIndicator size="large" color={t.muted} />
          <Text style={{ color: t.muted, fontSize: font.small }}>正在加载 {botName} 的消息…</Text>
        </View>
      );
    }
    if (error) {
      return (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: space.xl }}>
          <View style={{ width: "100%", maxWidth: 460 }}>
            <Notice theme={theme} tone="danger" message={error}>
              {onRetry ? (
                <Button theme={theme} size="sm" icon="RefreshCw" label="重试" onPress={onRetry} />
              ) : null}
            </Notice>
          </View>
        </View>
      );
    }
    return (
      <View
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          gap: space.sm,
          padding: space.xl,
        }}
      >
        <View
          style={{
            width: 44,
            height: 44,
            borderRadius: 22,
            backgroundColor: t.surface1,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: t.border,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon name="MessageSquare" size={20} color={t.muted} />
        </View>
        <Text style={{ color: t.foreground, fontSize: font.body, fontWeight: "600" }}>
          还没有消息
        </Text>
        <Text
          style={{
            color: t.muted,
            fontSize: font.small,
            textAlign: "center",
            maxWidth: 320,
            lineHeight: Math.round(font.small * 1.45),
          }}
        >
          向 {botName} 发送第一条消息即可开始对话。
        </Text>
      </View>
    );
  }, [botName, error, loading, onRetry, t.border, t.foreground, t.muted, t.surface1, theme]);

  const contentContainerStyle = useMemo(
    () => ({
      flexGrow: 1,
      paddingHorizontal: compact ? space.md : space.lg,
      paddingVertical: space.lg,
    }),
    [compact],
  );

  const webInteractionProps =
    Platform.OS === "web"
      ? {
          onWheel: stopAutoFollow,
          onTouchStart: stopAutoFollow,
          onPointerDown: stopAutoFollow,
          onKeyDown: (event: { key?: string; nativeEvent?: { key?: string } }) => {
            const key = event.key ?? event.nativeEvent?.key ?? "";
            if (SCROLL_KEYS.has(key)) {
              stopAutoFollow();
            }
          },
        }
      : {};

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: t.surface0 }}>
      <View style={{ flex: 1, minHeight: 0 }} {...webInteractionProps}>
        <FlatList
          ref={listRef}
          data={data}
          inverted={inverted}
          keyExtractor={keyExtractor}
          renderItem={renderItem}
          ListHeaderComponent={inverted ? null : topChrome}
          ListFooterComponent={inverted ? topChrome : null}
          ListEmptyComponent={!loading && !error && empty ? <>{empty}</> : emptyContent}
          style={{ flex: 1 }}
          contentContainerStyle={contentContainerStyle}
          onScroll={handleScroll}
          onScrollBeginDrag={stopAutoFollow}
          scrollEventThrottle={16}
          onContentSizeChange={handleContentSizeChange}
          onLayout={handleListLayout}
          maintainVisibleContentPosition={
            Platform.OS === "ios" ? { minIndexForVisible: 0, autoscrollToTopThreshold: 0 } : undefined
          }
          initialNumToRender={inverted ? 16 : Math.min(200, Math.max(20, data.length))}
          maxToRenderPerBatch={inverted ? 16 : 30}
          windowSize={10}
          removeClippedSubviews={false}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={
            Platform.OS === "ios" ? "interactive" : Platform.OS === "android" ? "on-drag" : "none"
          }
          showsVerticalScrollIndicator
        />
        {!nearBottom && messages.length > 0 ? (
          <View
            pointerEvents="box-none"
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: space.md,
              alignItems: "center",
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="回到底部"
              onPress={() => scrollToBottom(true)}
              style={({ pressed }) => ({
                width: 40,
                height: 40,
                borderRadius: 20,
                backgroundColor: pressed ? t.surface1 : t.surface2,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: t.border,
                alignItems: "center",
                justifyContent: "center",
                shadowColor: t.dark ? "rgba(0, 0, 0, 0.35)" : "rgba(0, 0, 0, 0.12)",
                shadowOffset: { width: 0, height: 2 },
                shadowRadius: 6,
                shadowOpacity: 1,
                elevation: 3,
              })}
            >
              <Icon name="ChevronDown" size={20} color={t.foreground} />
            </Pressable>
          </View>
        ) : null}
      </View>
      {error && messages.length > 0 ? (
        <View
          style={{
            width: "100%",
            alignItems: "center",
            paddingHorizontal: compact ? space.md : space.lg,
            paddingTop: space.xs,
            paddingBottom: space.sm,
          }}
        >
          <View style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH }}>
            <Notice theme={theme} tone="danger" message={error}>
              {onRetry ? (
                <Button theme={theme} size="sm" icon="RefreshCw" label="重试" onPress={onRetry} />
              ) : null}
            </Notice>
          </View>
        </View>
      ) : null}
    </View>
  );
}
