import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useId, useLayoutEffect, useState, type ComponentProps, type ComponentRef, type ReactNode, type Ref } from "react";
import { ActivityIndicator, Platform, Pressable, Text, View, useWindowDimensions } from "react-native";
import { Button, row } from "../ui/primitives";
import { CONTENT_MAX_WIDTH, nativeTokens, errorText } from "./native";
import { fieldStateStyle, multilineStyle } from "./theme";
import { applyCommand, clampHeight, commandQuery, commandsAt, filterCommands, MIN_INPUT_HEIGHT_WEB, ringRotations,
  resolveMaxInputHeight, type SlashCommand } from "./logic";
import type { BotHandle } from "./store";
import { isDraftSendShortcut } from "./launch";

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

export function Composer({ theme, inputId, inputRef, field, handle, notices, controls, actions, onSubmit }: {
  theme: PluginTheme; inputId?: string; inputRef?: Ref<ComponentRef<typeof TextInput>>;
  field: ComponentProps<typeof TextInput> & { "aria-describedby"?: string; value: string; onChangeText(text: string): void };
  handle?: BotHandle | null; notices?: ReactNode; controls?: ReactNode; actions: ReactNode; onSubmit(): void;
}) {
  const { colors } = theme;
  const tokens = nativeTokens(colors);
  const { width, height } = useWindowDimensions();
  const compact = width < 600;
  const [focused, setFocused] = useState(false);
  const [inputHeight, setInputHeight] = useState(MIN_INPUT_HEIGHT_WEB);
  const [cursor, setCursor] = useState<number>();
  const query = commandQuery(field.value, cursor ?? field.value.length);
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
            flexShrink: 1, gap: 12, backgroundColor: colors.surface1, borderWidth: 1,
            borderColor: tokens.borderAccent, borderRadius: 16, paddingVertical: compact ? 8 : 16,
            paddingHorizontal: compact ? 12 : 16,
            ...fieldStateStyle(colors, { hovered: false, focused }),
          }}>
            <View nativeID={inputId} style={{ flexShrink: 1 }}>
              <View aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants" pointerEvents="none"
                style={{ position: "absolute", top: 0, left: 0, right: 0, height: 1, overflow: "hidden", opacity: 0 }}>
                <Text onLayout={event => setInputHeight(event.nativeEvent.layout.height + 4)}
                  style={{ fontSize: 16, lineHeight: 22 }}>{field.value + "\u200b"}</Text>
              </View>
              <TextInput {...field} ref={inputRef} multiline
                onFocus={event => { setFocused(true); field.onFocus?.(event); }}
                onBlur={event => { setFocused(false); field.onBlur?.(event); }}
                onSelectionChange={event => { setCursor(event.nativeEvent.selection.end); field.onSelectionChange?.(event); }}
                onChangeText={text => { setCursor(undefined); field.onChangeText(text); }}
                onKeyPress={event => {
                  if (inputId && Platform.OS === "web") return;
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
            {controls}
            <View style={{ ...row, flexWrap: "wrap", justifyContent: "space-between", gap: 8 }}>{actions}</View>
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
  document?: { getElementById(id: string): { closest(selector: string): { setAttribute(key: string, value: string): void } | null } | null };
};

export function RoundButton({ theme: { colors }, disabled, busy, onPress }: {
  theme: PluginTheme; disabled: boolean; busy?: boolean; onPress(): void;
}) {
  const slot = useId();
  useLayoutEffect(() => {
    if (Platform.OS === "web") browser.document?.getElementById(slot)?.closest('[role="button"]')?.setAttribute("aria-busy", String(!!busy));
  }, [busy, slot]);
  return (
    <Pressable accessibilityRole="button" accessibilityLabel="发送" accessibilityState={{ busy, disabled }}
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
