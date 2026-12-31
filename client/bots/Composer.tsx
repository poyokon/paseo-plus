import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useId, useLayoutEffect, useRef, useState, type ComponentProps, type ComponentRef, type ReactNode, type Ref } from "react";
import { ActivityIndicator, Image, Platform, Pressable, Text, View, useWindowDimensions } from "react-native";
import { Button, row } from "../ui/primitives";
import { CONTENT_MAX_WIDTH, nativeTokens, errorText } from "./native";
import { multilineStyle } from "./theme";
import { applyCommand, clampHeight, commandQuery, commandsAt, filterCommands, MIN_INPUT_HEIGHT_WEB, ringRotations,
  recallPrompt, type RecallPosition, resolveMaxInputHeight, type SlashCommand } from "./logic";
import type { BotHandle } from "./store";
import { isDraftSendShortcut, type ImageQueue } from "./launch";
import { BOT_IMAGE_BYTES, BOT_MAX_IMAGES, botImageMime, botImageSchema, type BotImage } from "../../shared/bots";

export type PasteEvent = {
  clipboardData?: {
    files?: ArrayLike<File>;
    items?: ArrayLike<{ kind: string; type: string; getAsFile(): File | null }>;
  };
  preventDefault(): void;
};

type ImageEditor = { queue: ImageQueue; writable(): boolean; publish(): void };

export function readImage(file: File) {
  return new Promise<BotImage>((resolve, reject) => {
    const reader = new FileReader();
    reader.onabort = reader.onerror = () => reject();
    reader.onload = () => {
      const data = typeof reader.result === "string" ? reader.result.split(",")[1] : undefined;
      const parsed = botImageSchema.safeParse({ mimeType: file.type, data });
      if (parsed.success) resolve(parsed.data);
      else reject();
    };
    reader.readAsDataURL(file);
  });
}

export function clipboardImages(clipboard: NonNullable<PasteEvent["clipboardData"]>) {
  const items = Array.from(clipboard.items ?? []).filter(item => item.kind === "file" && item.type.startsWith("image/"));
  return items.length ? items.map(item => item.getAsFile())
    : Array.from(clipboard.files ?? []).filter(file => file.type.startsWith("image/"));
}

function pasteImages(event: PasteEvent, { queue, writable, publish }: ImageEditor) {
  const clipboard = event.clipboardData;
  if (!clipboard || !writable()) return;
  const files = clipboardImages(clipboard);
  if (!files.length) return;
  event.preventDefault();
  const pending = queue.pendingImages ?? 0;
  if ((queue.images?.length ?? 0) + pending + files.length > BOT_MAX_IMAGES) {
    queue.imageError = `每条消息最多粘贴 ${BOT_MAX_IMAGES} 张图片。`;
  } else if (files.some(file => !file?.size)) {
    queue.imageError = "无法读取剪贴板图片，请重新复制。";
  } else if (files.some(file => !botImageMime.safeParse(file?.type).success)) {
    queue.imageError = "仅支持 PNG、JPEG、WebP 和 GIF 图片。";
  } else if (files.some(file => file!.size > BOT_IMAGE_BYTES)) {
    queue.imageError = `单张图片不能超过 ${BOT_IMAGE_BYTES / 1024 / 1024} MiB。`;
  } else {
    queue.imageError = undefined;
    queue.pendingImages = pending + files.length;
    queue.reading = Promise.resolve(queue.reading).then(async () => {
      try {
        const images = await Promise.all(files.map(file => readImage(file!)));
        queue.images = [...queue.images ?? [], ...images];
      } catch {
        queue.imageError = "图片读取失败，请重新粘贴。";
      } finally {
        queue.pendingImages = (queue.pendingImages ?? 0) - files.length;
        if (!queue.pendingImages) queue.reading = undefined;
        publish();
      }
    });
  }
  publish();
}

export function useCommands(handle?: BotHandle | null, authorize?: () => Promise<void>) {
  const [state, setState] = useState<{ commands: SlashCommand[]; error?: string | null }>();
  useLayoutEffect(() => {
    if (!handle) return;
    let alive = true;
    setState(undefined);
    async function load(target: BotHandle) {
      await authorize?.();
      if (!alive) return;
      const result = await target.commands();
      if (result.agentId !== target.id) throw new Error("命令所属会话已变更");
      if (alive) setState({ commands: result.commands, error: result.error });
    }
    void load(handle).catch(error => { if (alive) setState({ commands: [], error: errorText(error) }); });
    return () => { alive = false; };
  }, [handle, authorize]);
  return state;
}

export function Composer({ theme, inputId, inputRef, imageEditor, field, handle, notices, controls, actions, history, onSubmit }: {
  imageEditor: ImageEditor;
  history?(): string[];
  theme: PluginTheme; inputId?: string; inputRef?: Ref<ComponentRef<typeof TextInput>>;
  field: ComponentProps<typeof TextInput> & { "aria-describedby"?: string; value: string; onChangeText(text: string): void };
  handle?: BotHandle | null; notices?: ReactNode; controls?: ReactNode; actions: ReactNode; onSubmit(): void;
}) {
  const { colors } = theme;
  const tokens = nativeTokens(colors);
  const { width, height } = useWindowDimensions();
  const compact = width < 600;
  const slot = useId();
  const wrapperId = inputId ?? slot;
  const { queue } = imageEditor;
  const recalled = useRef<RecallPosition | undefined>(undefined);
  useLayoutEffect(() => {
    if (!field.editable || !field.value || queue.images?.length || queue.reading) recalled.current = undefined;
  }, [field.value, field.editable, queue.images, queue.reading]);
  useLayoutEffect(() => {
    if (Platform.OS !== "web" || !field.editable) return;
    const wrapper = browser.document?.getElementById(wrapperId);
    const paste = (event: PasteEvent) => pasteImages(event, imageEditor);
    wrapper?.addEventListener?.("paste", paste);
    return () => wrapper?.removeEventListener?.("paste", paste);
  }, [wrapperId, field.editable, imageEditor]);
  const [focused, setFocused] = useState(false);
  const [inputHeight, setInputHeight] = useState(MIN_INPUT_HEIGHT_WEB);
  const [cursor, setCursor] = useState<number>();
  const recalling = recalled.current && recalled.current.items[recalled.current.index] === field.value;
  const query = recalling ? undefined : commandQuery(field.value, cursor ?? field.value.length);
  const commandsVisible = !!(query && field.editable && handle?.commands);
  const commandState = useCommands(commandsVisible ? handle : null);
  const commandList = query ? filterCommands(commandsAt(query.position, [], commandState?.commands ?? []), query.query) : [];
  const max = Math.min(240, resolveMaxInputHeight(height));
  return (
    <View collapsable={false} style={{ width: "100%", minHeight: 75, alignItems: "center", paddingHorizontal: compact ? 8 : 16,
      paddingBottom: 16, flexShrink: 1 }}>
      <View style={{ width: "100%", maxWidth: CONTENT_MAX_WIDTH, gap: 12, flexShrink: 1 }}>
        {notices && <ScrollView style={{ maxHeight: Math.max(88, height * 0.24), flexGrow: 0 }}
          keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 6 }}>{notices}</ScrollView>}
        <View style={{ position: "relative", width: "100%", flexShrink: 1 }}>
          {commandsVisible && query && <ScrollView keyboardShouldPersistTaps="handled"
            style={{ maxHeight: 156, backgroundColor: colors.surface1, borderRadius: 8 }}>
            {!commandList.length && <Text style={{ color: colors.foregroundMuted, padding: 8 }}>
              {commandState?.error || (commandState ? "没有匹配的命令或技能" : "正在读取命令…")}
            </Text>}
            {commandList.map(command => <Button key={command.name} theme={theme} size="sm" variant="ghost"
              label={`/${command.name}  ${command.description}`} onPress={() => {
                const next = applyCommand(field.value, query, command);
                field.onChangeText(next.text);
                setCursor(next.cursor);
              }} />)}
          </ScrollView>}
          <View testID="bots-composer" style={{
            flexShrink: 1, gap: 6, backgroundColor: colors.surface1, borderWidth: 1,
            borderColor: focused ? colors.accent : tokens.borderAccent, borderRadius: 16, paddingVertical: 10,
            paddingHorizontal: compact ? 12 : 16,
          }}>
            {queue.imageError && <Text accessibilityRole="alert" style={{ color: colors.foreground }}>{queue.imageError}</Text>}
            {queue.reading && <Text style={{ color: colors.foregroundMuted }}>正在读取图片…</Text>}
            {!!queue.images?.length && <ScrollView horizontal keyboardShouldPersistTaps="handled"
              style={{ flexGrow: 0 }} contentContainerStyle={{ gap: 8 }}>
              {queue.images.map((image, index) => <View key={index} style={{ width: 72, height: 72 }}>
                <Image source={{ uri: `data:${image.mimeType};base64,${image.data}` }} resizeMode="cover"
                  accessibilityLabel={`待发图片 ${index + 1}`} style={{ width: 72, height: 72, borderRadius: 8 }} />
                <Pressable accessibilityRole="button" accessibilityLabel={`移除图片 ${index + 1}`}
                  disabled={!field.editable} onPress={() => {
                    if (!imageEditor.writable()) return;
                    queue.images = queue.images?.filter(item => item !== image);
                    queue.imageError = undefined;
                    imageEditor.publish();
                  }} style={{ position: "absolute", right: 0, top: 0, padding: 6, borderRadius: 12, backgroundColor: colors.surface2 }}>
                  <Icon name="X" size={14} color={colors.foreground} />
                </Pressable>
              </View>)}
            </ScrollView>}
            <View nativeID={wrapperId} style={{ flexShrink: 1 }}>
              <View aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants" pointerEvents="none"
                style={{ position: "absolute", top: 0, left: 0, right: 0, height: 1, overflow: "hidden", opacity: 0 }}>
                <Text onLayout={event => setInputHeight(event.nativeEvent.layout.height + 4)}
                  style={{ fontSize: 16, lineHeight: 22 }}>{field.value + "\u200b"}</Text>
              </View>
              <TextInput {...field} ref={inputRef} multiline
                onFocus={event => { setFocused(true); field.onFocus?.(event); }}
                onBlur={event => { setFocused(false); field.onBlur?.(event); }}
                onSelectionChange={event => { setCursor(event.nativeEvent.selection.end); field.onSelectionChange?.(event); }}
                onChangeText={text => { recalled.current = undefined; setCursor(undefined); field.onChangeText(text); }}
                onKeyPress={event => {
                  if (inputId && Platform.OS === "web") return;
                  if (history && field.editable && !queue.images?.length && !queue.reading && !commandsVisible) {
                    const recalledValue = recallPrompt(event.nativeEvent, field.value, recalled.current, history);
                    if (recalledValue) {
                      event.preventDefault();
                      recalled.current = recalledValue.position;
                      setCursor(undefined);
                      field.onChangeText(recalledValue.text);
                      return;
                    }
                  }
                  if (isDraftSendShortcut(event.nativeEvent, Platform.OS === "web")) {
                    event.preventDefault();
                    if (field.editable) onSubmit();
                  }
                }}
                placeholderTextColor={colors.foregroundMuted}
                style={{ ...multilineStyle(colors, MIN_INPUT_HEIGHT_WEB), height: clampHeight(inputHeight, MIN_INPUT_HEIGHT_WEB, max),
                  color: colors.foreground, fontSize: 16, lineHeight: 22, fontWeight: "normal", paddingHorizontal: 0,
                  paddingVertical: 0, borderWidth: 0, backgroundColor: colors.surface1, opacity: field.editable ? 1 : 0.75 }} />
            </View>
            <View testID="bots-toolbar" style={{ ...row, gap: controls ? 2 : 8 }}>
              {controls}
              {controls ? <View style={{ ...row, marginLeft: "auto", maxWidth: "100%", gap: 0 }}>{actions}</View> : actions}
            </View>
          </View>
        </View>
      </View>
    </View>
  );
}

export function Ring({ size, stroke, percent, track, progress }: { size: number; stroke: number; percent: number; track: string; progress: string }) {
  const half = size / 2;
  const { right, left } = ringRotations(percent);
  const arc = (rotation: number, offset: number) => ({
    position: "absolute" as const,
    top: 0,
    left: offset,
    width: size,
    height: size,
    borderRadius: half,
    borderWidth: stroke,
    borderTopColor: progress,
    borderRightColor: progress,
    borderBottomColor: "transparent",
    borderLeftColor: "transparent",
    transform: [{ rotate: `${rotation}deg` }],
  });
  return (
    <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: size, height: size }}>
      <View style={{ position: "absolute", top: 0, left: 0, width: size, height: size, borderRadius: half, borderWidth: stroke, borderColor: track }} />
      {percent > 0 ? (
        <View style={{ position: "absolute", top: 0, left: half, width: half, height: size, overflow: "hidden" }}>
          <View style={arc(right, -half)} />
        </View>
      ) : null}
      {left !== null ? (
        <View style={{ position: "absolute", top: 0, left: 0, width: half, height: size, overflow: "hidden" }}>
          <View style={arc(left, 0)} />
        </View>
      ) : null}
    </View>
  );
}

const browser = globalThis as unknown as {
  document?: { getElementById(id: string): {
    addEventListener?(name: "paste", listener: (event: PasteEvent) => void): void;
    removeEventListener?(name: "paste", listener: (event: PasteEvent) => void): void;
    closest(selector: string): { setAttribute(key: string, value: string): void } | null } | null };
};

export function RoundButton({ theme: { colors }, disabled, busy, label = "发送", onPress }: {
  theme: PluginTheme; disabled: boolean; busy?: boolean; label?: string; onPress(): void;
}) {
  const slot = useId();
  useLayoutEffect(() => {
    if (Platform.OS === "web") browser.document?.getElementById(slot)?.closest('[role="button"]')?.setAttribute("aria-busy", String(!!busy));
  }, [busy, slot]);
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ busy, disabled }}
      disabled={disabled} onPress={onPress}
      style={({ pressed }) => ({ minWidth: 44, minHeight: 44, justifyContent: "center", alignItems: "center",
        opacity: disabled && !busy ? 0.5 : pressed ? 0.75 : 1 })}>
      <View style={{ width: 28, height: 28, borderRadius: 14, alignItems: "center", justifyContent: "center", backgroundColor: colors.accent }}>
        <View nativeID={slot} style={{ width: 16, height: 16, justifyContent: "center", alignItems: "center" }}>
          {busy ? <ActivityIndicator size="small" color={colors.accentForeground} />
            : <Icon name="ArrowUp" size={16} color={colors.accentForeground} />}
        </View>
      </View>
    </Pressable>
  );
}
